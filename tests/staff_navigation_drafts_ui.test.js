const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
// jsdom 31 avoids repeated named lookups for form.elements.length. Keep it local
// until other fixtures can focus controls without hidden ancestors (#612).
const { JSDOM } = require('jsdom-navigation');
const { emailHistoryPage, titleQueuePage } = require('./helpers/staff-controller.cjs');
const postedCommand = call => call.init.method === 'POST' && !call.url.endsWith('/title-requests/queue');

const frontend = path.join(__dirname, '..', 'src', 'Asap.Web', 'Frontend');
let actorKey;
const operationStorageKey = staff => `asap.staff.operation.${staff.tenantId || ''}.${staff.id || ''}.${encodeURIComponent(actorKey(staff))}`;
const id = '9007199254740993';
const response = (status, body) => ({ ok: status < 400, status,
  statusText: status < 400 ? 'OK' : 'Request failed', json: async () => body });
function queuedWorkflowAcknowledgement(parsed) {
  const data = { jobId: 'workflow-job-1', organizationId: Number(parsed.searchParams.get('organizationId') || 1) };
  if (parsed.pathname.endsWith('/workflow/manual-runs')) data.operationId = parsed.searchParams.get('operationId');
  if (parsed.searchParams.get('force') === 'true') data.manualRunId = parsed.searchParams.get('operationId');
  return { code: 'queued', ...data };
}
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 45)); };
const systemOrganization = { id: 1, name: 'System', abbreviation: null, organizationCodeId: 1,
  parentOrganizationId: null, isActive: true, version: 'org-1-v1' };
const libraryOrganization = (id, name, isActive = true) => ({ id, name, abbreviation: `L${id}`,
  organizationCodeId: 2, parentOrganizationId: 1, isActive, version: `org-${id}-v1` });
const defaultOrganizations = [systemOrganization, libraryOrganization(2, 'Library A'), libraryOrganization(3, 'Library B')];
const organizationCatalog = libraries => [systemOrganization, ...libraries];
const participationSwitch = (ui, id) => ui.get(`#settings-organizations-list [data-organization-id="${id}"] [role="switch"]`);
function settingsSnapshot(organizationId, organizations = defaultOrganizations) {
  const system = organizationId === 'system';
  const organization = system ? null : organizations.find(item => String(item.id) === String(organizationId));
  const libraries = organizations.filter(item => item.id > 1 && item.organizationCodeId === 2);
  const emptySet = { exists: false, values: [] };
  const configuredSystem = {
    workflow: {},
    patron: { loginNote: 'Saved login note' },
    email: { fromAddress: 'system@example.org', fromName: 'System' },
    publicationOptions: emptySet,
    commonCreators: emptySet,
    allowedPatronCodeIds: emptySet,
    providers: [],
    formats: [],
    templates: [],
    branding: { hasLogo: false, altText: 'System alt' }
  };
  const libraryOverride = {
    workflow: {}, patron: {}, email: {},
    publicationOptions: emptySet, commonCreators: emptySet, allowedPatronCodeIds: emptySet,
    providers: [], formats: [], templates: [], branding: { hasLogo: false, altText: null }
  };
  return {
    orgId: organizationId,
    version: 'settings-v1',
    organization: system ? null : organization ? {
      id: organization.id, name: organization.name, abbreviation: organization.abbreviation,
      active: organization.isActive, version: organization.version
    } : null,
    stored: {
      configuredSystem,
      libraryOverride: system ? null : libraryOverride,
      systemSettings: {
        patronEmbedAllowedOrigins: [],
        enabledLibraryOrgIds: libraries.filter(item => item.isActive).map(item => item.id).sort((first, second) => first - second),
        libraryOrgIds: libraries.map(item => item.id).sort((first, second) => first - second)
      }, polaris: {}, workflow: {}, patron: {}, email: {}, origins: [],
      publicationOptions: [], commonCreators: [], allowedPatronCodeIds: [],
      providers: [], formats: [], customFields: [], formatRules: [], templates: [], autoClaimRules: [],
      branding: { hasLogo: false, altText: null }
    },
    effective: {
      allowedPatronCodeIds: [], publicationOptions: [], commonCreators: [],
      externalSearchProviders: [], formats: [], customFields: [],
      email: { fromAddress: 'system@example.org', fromName: 'System' }, logoAltText: 'System alt'
    },
    patronCodeChoices: [], autoClaimStaff: [],
    ui_text: { loginNote: 'Saved login note' }, workflow: {},
    emails: { fromAddress: 'system@example.org', fromName: 'System', templates: [] }
  };
}
function setSavedCreators(snapshot, values = ['Saved creator']) {
  snapshot.stored.configuredSystem.commonCreators = { exists: true, values };
  snapshot.stored.commonCreators = snapshot.effective.commonCreators = values;
}

async function until(predicate, message) {
  const deadline = Date.now() + 2500;
  while (!predicate() && Date.now() < deadline) await settle();
  assert.ok(predicate(), message);
}

async function fixture(route, journey, options = {}) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-navigation-drafts-'));
  let dom, app;
  try {
    fs.cpSync(path.join(frontend, 'staff'), path.join(temporary, 'staff'), { recursive: true });
    fs.cpSync(path.join(frontend, 'shared'), path.join(temporary, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
    dom = new JSDOM(fs.readFileSync(path.join(frontend, 'staff/index.html'), 'utf8'), {
      url: `https://localhost/staff/${route}`, pretendToBeVisual: true
    });
    Object.assign(global, { window: dom.window, document: dom.window.document,
      Node: dom.window.Node, HTMLElement: dom.window.HTMLElement, DOMParser: dom.window.DOMParser,
      FormData: dom.window.FormData, URLSearchParams: dom.window.URLSearchParams });
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    if (options.delayedHistoryBack) {
      // Expose attempts to navigate while dialog Close is still restoring history.
      const nativeHistoryBack = dom.window.history.back.bind(dom.window.history);
      dom.window.history.back = () => dom.window.setTimeout(nativeHistoryBack, 150);
    }
    const gridPath = path.join(frontend, 'vendor/gridjs/6.2.0/gridjs.umd.js');
    delete require.cache[require.resolve(gridPath)];
    dom.window.gridjs = require(gridPath);
    let staff = { id: '20', role: options.role || 'super_admin', organizationId: options.role === 'staff' ? 2 : 1,
      organizationName: 'System', displayName: 'Staff', version: 'actor-v1', ...options.staff };
    let organizations = options.organizations || defaultOrganizations;
    if (options.retainedOperation) {
      dom.window.sessionStorage.setItem(operationStorageKey(staff), JSON.stringify({ actorKey: actorKey(staff), ...options.retainedOperation }));
    }
    for (const [key, value] of options.storage || []) dom.window.sessionStorage.setItem(key, value);
    let request = { id, type: 'title_request', version: 'v1', title: 'Saved title', author: null,
      identifier: '9780000000001', bibid: 9001, bibidStaffVerified: options.verified !== false,
      libraryOrgId: options.requestLibrary || 2, libraryOrgName: 'Library A',
      status: options.status || 'suggestion', format: 'book', formatLabel: 'Book', autohold: true, notes: '', customFields: {},
      holdOperation: options.holdOperation || null,
      claimedByStaffUserId: null, workflowTags: [], capabilities: {
        canEditIdentifier: true, canChangeBib: true, canChangeWorkflowState: true, canClaim: true,
        allowedActions: ['edit', 'purchase', 'alreadyOwn', 'catalogFound', 'reject', 'silentClose'] },
      ...options.request };
    let copyRequest = { id: '71', type: 'additional_copy', version: 'copy-v1', status: 'open',
      libraryOrgId: 2, libraryOrgName: 'Library A', title: 'Additional copy', bibid: 9001,
      claimedByStaffUserId: null, capabilities: { canClaim: true, canAssign: true, canClose: true },
      ...options.copyRequest };
    const calls = [];
    const confirms = [];
    let discard = false;
    let operationResponse = null;
    let apiResponse = options.api || null;
    global.fetch = async (url, init = {}) => {
      calls.push({ url, init });
      const parsed = new URL(url, dom.window.location.href);
      const pathname = parsed.pathname;
      const queueQuery = pathname.endsWith('/title-requests/queue') ? JSON.parse(init.body) : null;
      if (queueQuery) parsed.searchParams.set('scope', queueQuery.scope);
      if (apiResponse) {
        const result = await apiResponse({ url, init, parsed, pathname, staff, request });
        if (result !== undefined) {
          if (queueQuery && result.ok) {
            const population = await result.json();
            return response(result.status, Array.isArray(population.items) ? titleQueuePage(queueQuery, population, staff.id) : population);
          }
          return pathname.endsWith('/email-operations') && result.ok
            ? response(result.status, emailHistoryPage({ libraries: organizations.filter(item => item.id > 1 && item.organizationCodeId === 2), ...await result.json() }, url))
            : result;
        }
      }
      if (pathname.endsWith('/session')) return response(200, { authenticated: true, accessAllowed: true, staff, antiforgeryToken: 'token' });
      if (pathname.endsWith('/email-readiness')) return response(200, {});
      if (pathname.endsWith('/email-operations/test-context')) {
        const organizationId = Number(parsed.searchParams.get('organizationId'));
        return response(200, { code: 'ok', data: { organizationId, scopeName: `Saved scope ${organizationId}`,
          fromAddress: 'saved@example.org', recipient: 'primary@example.org', deliveryMode: 'postmark',
          state: 'ready', configurationVersion: 'A'.repeat(64) } });
      }
      if (pathname.endsWith('/organizations')) return response(200, { code: 'ok', data: organizations });
      if (pathname.endsWith('/settings') && init.method !== 'POST') {
        const requestedScope = parsed.searchParams.get('orgId');
        return response(200, settingsSnapshot(requestedScope === '1' ? 'system' : requestedScope || 'system', organizations));
      }
      if (pathname.endsWith('/patron-codes')) return response(200, { data: [] });
      if (queueQuery) {
        return response(200, titleQueuePage(queueQuery, {
          organizations: organizations.filter(item => item.id > 1 && item.organizationCodeId === 2 && item.isActive),
          items: options.titleItems || [request]
        }, staff.id));
      }
      if (pathname.endsWith('/closed-deletion-preview')) {
        const scope = parsed.searchParams.get('scope');
        const items = (options.titleItems || [request]).filter(item => item.status === 'closed' &&
          (scope === 'all' || scope === String(item.libraryOrgId)));
        return response(200, { scope, items });
      }
      if (pathname.endsWith('/additional-copies')) {
        const scope = parsed.searchParams.get('scope') || 'all';
        return response(200, { scope, status: parsed.searchParams.get('status') || 'open',
          organizations: organizations.filter(item => item.id > 1 && item.organizationCodeId === 2 && item.isActive),
          availableLibraries: organizations.filter(item => item.id > 1 && item.organizationCodeId === 2 && item.isActive),
          items: options.copyItems || (options.copyRequest ? [copyRequest] : []) });
      }
      if (pathname.endsWith(`/title-requests/${id}`)) {
        const scope = parsed.searchParams.get('scope');
        if (scope && scope !== 'all' && scope !== String(request.libraryOrgId)) return response(404, {});
        return response(200, request);
      }
      if (pathname.endsWith(`/additional-copies/${copyRequest.id}`)) return response(200, copyRequest);
      if (pathname.endsWith('/config') || pathname.endsWith('/suggestion-configuration')) {
        const configuration = { availableFormats: ['book'], formatLabels: { book: 'Book' },
          publicationOptions: ['published'], additionalFieldDefinitions: [], formatRules: { book: { messageBehavior: 'none' } } };
        return response(200, pathname.endsWith('/config') ? configuration :
          { libraryOrgId: Number(parsed.searchParams.get('libraryOrgId')), configuration });
      }
      if (pathname.endsWith('/research-configuration')) return response(200, {});
      if (pathname.endsWith('/bib-lookup')) {
        const detail = { bibId: 9001, requestId: request.id, libraryOrgId: request.libraryOrgId,
          version: request.version, title: request.title, author: null };
        const body = JSON.parse(init.body);
        return response(200, body.mode === 'bib' ? detail : { ...body, totalMatches: 1,
          pageSize: 10, hasPreviousPage: false, hasNextPage: false, results: [detail] });
      }
      if (pathname.endsWith('/additional-copy') && init.method === 'GET') return response(200, {
        version: request.version, bibid: request.bibid, openCount: 0, emailPurchaseReminderDefault: false });
      if (pathname.endsWith('/assignment-candidates')) return response(200, {
        candidates: [{ id: '20', displayName: 'Staff A' }, { id: '21', displayName: 'Staff B' }] });
      if (pathname.endsWith('/pickup-options')) return response(200, {
        version: request.version, selectedPickupBranchId: 101, currentPreferredPickupBranchId: 101,
        pickupBranches: [{ id: 101, label: 'Main' }, { id: 102, label: 'Branch' }] });
      if (pathname.endsWith('/rejection-templates')) return response(200, {
        items: [{ id: '1', name: 'Default' }, { id: '2', name: 'Other' }], defaultTemplateId: '1' });
      if (pathname.endsWith('/patron-lookup')) return response(200, {
        status: 'verified', libraryOrgId: 3, libraryOrgName: 'Library B',
        patron: { patron: { barcode: '20000000000001', name: 'Patron' },
          pickupBranches: [{ id: 101, label: 'Main' }], currentPreferredPickupBranchId: 101,
          preferredPickupBranchId: 101 } });
      if (pathname.endsWith('/suggestions')) return operationResponse ? operationResponse() : response(409, {
        code: 'duplicate_open_request', duplicate: { id, matchType: 'title_format' } });
      if (pathname.endsWith('/workflow/queues')) return response(200, { scopeOrganizationId: Number(parsed.searchParams.get('organizationId') || 1), items: [] });
      if (pathname.endsWith('/email-operations')) return response(200, emailHistoryPage({ items: [],
        libraries: organizations.filter(item => item.id > 1 && item.organizationCodeId === 2) }, url));
      if (pathname.endsWith('/audit')) return response(200, { code: 'ok', data: { items: [], count: 0, page: 1, pageSize: 25,
        actors: [], libraries: organizations.filter(item => item.id > 1) } });
      if (init.method === 'DELETE') return operationResponse ? operationResponse() : response(200, { deleted: true });
      if (init.method === 'POST') {
        if (operationResponse) return operationResponse({ url, init, parsed, pathname });
        if (pathname.startsWith('/api/asap/staff/additional-copies/')) {
          copyRequest = { ...copyRequest, version: 'copy-v2' };
          return response(200, { committed: true, request: copyRequest, finalStatus: copyRequest.status });
        }
        request = { ...request, version: 'v2', title: JSON.parse(init.body || '{}').title || request.title };
        return response(200, { committed: true, request, finalStatus: request.status });
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, message => { confirms.push(message); return discard; });
    const module = await import(pathToFileURL(path.join(temporary, 'staff/js/workflow.js')).href);
    app = module.createWorkflowApp();
    await app.start();
    await settle();
    const get = selector => document.querySelector(selector);
    const edit = (selector, value) => { const control = get(selector); control.value = value;
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    const back = async () => { dom.window.history.back(); await settle(); await settle(); };
    const forward = async () => { dom.window.history.forward(); await settle(); await settle(); };
    await journey({ dom, get, edit, back, forward, calls, confirms,
      allowDiscard: () => { discard = true; },
      denyDiscard: () => { discard = false; },
      readRequest: () => request,
      readCopyRequest: () => copyRequest,
      setOperation: fn => { operationResponse = fn; },
      setApi: fn => { apiResponse = fn; },
      setOrganizations: rows => { organizations = rows; },
      readStaff: () => staff,
      setStaff: value => { staff = { ...staff, ...value }; },
      params: () => new URL(dom.window.location.href).searchParams,
      closeDetail: async () => {
        get('#close-request').click();
        // Closing the dialog may still be awaiting an asynchronous history traversal.
        await until(() => !get('#request-dialog').open &&
          !new URL(dom.window.location.href).searchParams.has('request'), 'detail closed and history restored');
      },
      open: async () => { await until(() => get('.grid-open'), 'queue opener'); get('.grid-open').click();
        await until(() => get('#request-dialog').open, 'detail opened'); } });
  } finally {
    app?.dispose();
    if (dom && options.storage) {
      options.storage.clear();
      for (let index = 0; index < dom.window.sessionStorage.length; index += 1) {
        const key = dom.window.sessionStorage.key(index);
        options.storage.set(key, dom.window.sessionStorage.getItem(key));
      }
    }
    dom?.window.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

const cases = [];
const test = (name, body) => cases.push({ name, body });
function selectSettingsScope(ui, value) {
  const scope = ui.get('#settings-scope');
  scope.value = value;
  scope.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
}

for (const result of ['success', 'failed refresh', 'uncertain', 'rejected', 'pending']) {
  test('Settings ownership rejects an earlier library preparation after System Save: ' + result, () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const old = Promise.withResolvers(), save = Promise.withResolvers();
      const reads = [], writes = [];
      const form = ui.get('#settings-form'), header = ui.get('#settings-message');
      let signal, fail = result === 'failed refresh';
      ui.setApi(({ pathname, parsed, init }) => {
        if (!pathname.endsWith('/settings')) return;
        if (init.method === 'POST') {
          const body = JSON.parse(init.body);
          writes.push([body.orgId, body.version]);
          return writes.length === 1 ? save.promise : response(409, { code: 'stale_version' });
        }
        const scope = parsed.searchParams.get('orgId');
        reads.push(scope);
        if (reads.length === 1) { signal = init.signal; return old.promise; }
        if (fail) return response(503, { message: 'Refresh unavailable' });
        const data = settingsSnapshot(scope);
        data.version = scope + '-current';
        data.ui_text.loginNote = data.stored.configuredSystem.patron.loginNote = 'New note';
        return response(200, data);
      });
      selectSettingsScope(ui, '2');
      await until(() => signal, 'Library preparation started');
      ui.setOrganizations([systemOrganization, libraryOrganization(2, 'Current A'), libraryOrganization(3, 'Library B')]);
      ui.edit('#patron-login-note', 'New note');
      ui.get('#settings-save').click();
      await until(() => writes.length === 1, 'System Save owns the form');
      const release = async () => {
        const feedback = [header.textContent, ui.get('#app-status').textContent];
        old.resolve(result === 'rejected' ? response(503, { message: 'Obsolete failure' }) : response(200, settingsSnapshot('2')));
        await settle();
        assert.deepEqual([header.textContent, ui.get('#app-status').textContent], feedback);
        assert.equal(ui.get('#settings-scope').value, 'system');
        assert.equal(ui.params().get('settingsScope'), 'system');
        assert.equal(ui.get('#patron-login-note').value, 'New note');
        assert.equal(signal.aborted, true);
      };
      if (result === 'pending') {
        await release();
        assert.equal(form.inert, true);
        assert.equal(form.getAttribute('aria-busy'), 'true');
      }
      const rejected = result === 'rejected', uncertain = result === 'uncertain';
      save.resolve(uncertain || rejected ? response(uncertain ? 503 : 400, { code: rejected ? 'settings_invalid' : undefined, message: 'Save failed' })
        : response(200, { code: 'saved', data: { orgId: 'system', version: 'ack' } }));
      await until(() => !form.hasAttribute('aria-busy'), 'Save settled');
      if (result !== 'pending') await release();
      assert.deepEqual(writes, [['system', 'settings-v1']]);
      assert.deepEqual(reads, rejected || uncertain ? ['2'] : ['2', 'system']);
      assert.equal(form.inert, fail || uncertain);
      if (rejected) {
        assert.equal(ui.get('#settings-save').disabled, false);
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        return;
      }
      if (fail || uncertain) {
        assert.match(header.textContent, fail ? /Refresh unavailable/ : /uncertain/);
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        fail = false;
        ui.allowDiscard();
        ui.get('#settings-refresh').click();
        await until(() => !form.inert, 'Explicit authoritative recovery');
      }
      assert.equal(ui.get('#settings-version').value, 'system-current');
      assert.match(ui.get('#settings-scope option[value="2"]').textContent, /Current A/);
      selectSettingsScope(ui, '2');
      await until(() => ui.get('#settings-version').value === '2-current', 'Fresh library snapshot');
      assert.equal(ui.get('#patron-login-note').value, 'New note');
      ui.edit('#patron-login-note', 'Library draft');
      ui.get('#settings-save').click();
      await until(() => /edits are retained/.test(header.textContent), 'Subsequent genuine conflict');
      assert.deepEqual(writes, [['system', 'settings-v1'], ['2', '2-current']]);
      assert.deepEqual(reads, result === 'failed refresh' ? ['2', 'system', 'system', '2'] : ['2', 'system', '2']);
    }));
}

for (const action of ['reset', 'logo', 'sync', 'participation', 'blocked sync']) {
  const source = action === 'reset' ? '2' : 'system';
  test('Settings ownership during scope preparation and ' + action, () =>
    fixture('?stage=settings&settingsScope=' + source + '#settings-polaris', async ui => {
      const pending = Promise.withResolvers();
      let signal;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings')) { signal = init.signal; return pending.promise; }
        if (init.method === 'POST') return response(400, { code: 'antiforgery_failed', message: 'Rejected change' });
      });
      ui.allowDiscard();
      selectSettingsScope(ui, '3');
      await until(() => signal, 'Scope preparation started');
      if (action === 'reset') {
        ui.get('#settings-reset-trigger').click();
        ui.get('#settings-reset').click();
      } else if (action === 'logo') ui.get('#clear-branding-logo').click();
      else if (action === 'participation') participationSwitch(ui, 2).click();
      else {
        if (action === 'blocked sync') ui.edit('#patron-login-note', 'Competing edit');
        ui.get('#btn-sync-organizations').click();
      }
      const blocked = action === 'blocked sync';
      if (!blocked) await until(() => ui.calls.some(postedCommand) && !ui.get('#settings-form').inert, 'Rejected mutation');
      else assert.match(ui.get('#settings-message').textContent, /draft|unsaved/i);
      pending.resolve(response(200, settingsSnapshot('3')));
      await settle();
      assert.equal(ui.calls.filter(postedCommand).length, blocked ? 0 : 1);
      assert.equal(ui.get('#settings-scope').value, blocked ? '3' : source);
      assert.equal(signal.aborted, !blocked);
    }));
}

for (const mutation of ['sync', 'participation']) {
  test('Settings ownership restores rejected Back navigation after catalog ' + mutation, () =>
    fixture('?stage=settings&settingsScope=2#settings-polaris', async ui => {
      selectSettingsScope(ui, 'system');
      await until(() => ui.params().get('settingsScope') === 'system', 'System accepted');
      const accepted = window.location.href, index = window.history.state.asapStaff.index;
      const old = Promise.withResolvers();
      let started = false, committed = false;
      ui.setApi(({ pathname, parsed }) => {
        if (pathname.endsWith('/settings') && parsed.searchParams.get('orgId') === '2') {
          started = true;
          return old.promise;
        }
        if (pathname.endsWith('/organizations/sync')) {
          committed = true;
          return response(200, { code: 'synced', data: { received: 3, changed: 1 } });
        }
        if (pathname.endsWith('/organizations/2/deactivate')) {
          committed = true;
          ui.setOrganizations([systemOrganization, libraryOrganization(2, 'Library A', false), libraryOrganization(3, 'Library B')]);
          return response(200, { code: 'deactivated', data: { organizationId: 2, revokedPatronSessions: 0, version: 'v2' } });
        }
      });
      await ui.back();
      assert.equal(started, true);
      ui.allowDiscard();
      if (mutation === 'sync') ui.get('#btn-sync-organizations').click();
      else participationSwitch(ui, 2).click();
      await until(() => committed && !ui.get('#settings-form').inert, 'Catalog refreshed');
      old.resolve(response(200, settingsSnapshot('2')));
      await settle();
      assert.equal(ui.get('#settings-scope').value, 'system');
      assert.equal(window.location.href, accepted);
      assert.equal(window.history.state.asapStaff.index, index);
      assert.equal(ui.calls.filter(postedCommand).length, 1);
      ui.setApi(null);
      await ui.back();
      await until(() => ui.get('#settings-scope').value === '2', 'A new Back remains usable');
    }));
}


test('Settings ownership rechecks a completed history target before committing renewed consent', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const pending = Promise.withResolvers();
    let started = false;
    ui.setApi(({ pathname, init }) => {
      if (!pathname.endsWith('/settings')) return;
      if (init.method === 'POST') return response(400, { code: 'settings_invalid', message: 'Rejected change' });
      started = true;
      return pending.promise;
    });
    require('./helpers/confirmation.cjs').answerConfirmations(window, () => null);
    window.history.pushState({}, '', '?stage=settings&settingsScope=2');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
    await until(() => started, 'Preparing history target');
    ui.edit('#patron-login-note', 'Keep draft');
    pending.resolve(response(200, settingsSnapshot('2')));
    await until(() => ui.get('#confirmation-dialog')?.open, 'Prepared target awaiting renewed consent');
    ui.get('#settings-save').click();
    await until(() => /Rejected change/.test(ui.get('#settings-message').textContent), 'Save rejected with draft unchanged');
    ui.get('#confirmation-dialog .form-actions button:last-child').click();
    await settle();
    assert.equal(ui.params().get('settingsScope'), 'system');
    assert.equal(ui.get('#settings-scope').value, 'system');
    assert.equal(ui.get('#patron-login-note').value, 'Keep draft');
    assert.equal(ui.calls.filter(postedCommand).length, 1);
  }));


function chooseStaffRole(ui, role) {
  ui.edit('#staff-add-role', role);
  ui.get('#staff-add-role').dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
}

function staffCreation(ui) {
  return ['email', 'role', 'organization'].map(field => ui.get('#staff-add-' + field).value);
}

for (const change of ['role', 'library', 'all']) {
  test('Staff Access discards Create on confirmed departure: ' + change, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const writes = [];
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/users')) return;
        if (init.method !== 'POST') return response(200, { users: [] });
        writes.push(JSON.parse(init.body));
        return response(409, { code: 'identity_already_exists' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => !ui.get('#staff-refresh').disabled, 'Roster ready');
      ui.get('#staff-add-toggle').click();
      assert.deepEqual(staffCreation(ui), ['', 'staff', '2']);
      if (change === 'role') chooseStaffRole(ui, 'super_admin');
      else ui.edit('#staff-add-organization', '3');
      if (change === 'all') {
        ui.edit('#staff-add-email', 'draft@example.org');
        chooseStaffRole(ui, 'admin');
        ui.denyDiscard();
        ui.get('[data-view="queue"]').click();
        await until(() => ui.confirms.length === 1, 'Canceled departure');
        assert.deepEqual(staffCreation(ui), ['draft@example.org', 'admin', '3']);
        assert.equal(ui.get('#staff-add-form').hidden, false);
        assert.equal(ui.get('.settings-save-bar').hidden, false);
      }
      ui.allowDiscard();
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Confirmed departure');
      ui.get('#settings-view-tab').click();
      await until(() => !ui.get('#settings-view').hidden && !ui.get('#staff-refresh').disabled, 'Staff returned');
      assert.equal(ui.get('#staff-add-form').hidden, true);
      assert.equal(ui.get('.settings-save-bar').hidden, true);
      assert.equal(writes.length, 0);
      ui.get('#staff-add-toggle').click();
      assert.equal(ui.get('#staff-add-email').value, '');
      ui.edit('#staff-add-email', 'fresh@example.org');
      ui.get('#staff-add-submit').click();
      await until(() => /already exists/.test(ui.get('#staff-access-status').textContent), 'Definitive rejection');
      assert.deepEqual(writes, [{ email: 'fresh@example.org', role: 'staff', organizationId: 2 }]);
      assert.deepEqual(staffCreation(ui), ['fresh@example.org', 'staff', '2']);
      assert.equal(ui.get('#staff-add-organization').disabled, false);
    }));
}

test('Staff Access defaults follow accepted scope, Cancel and authorized reloads', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(200, { users: [] }) : undefined);
    ui.get('#settings-nav-staff').click();
    await until(() => !ui.get('#staff-refresh').disabled, 'Roster ready');
    ui.get('#staff-add-toggle').click();
    ui.edit('#staff-add-email', 'draft@example.org');
    chooseStaffRole(ui, 'super_admin');
    ui.denyDiscard();
    selectSettingsScope(ui, '3');
    await until(() => ui.confirms.length === 1, 'Canceled scope switch');
    assert.deepEqual(staffCreation(ui), ['draft@example.org', 'super_admin', '1']);
    assert.equal(ui.get('#staff-add-organization').disabled, true);
    ui.allowDiscard();
    selectSettingsScope(ui, '3');
    await until(() => ui.params().get('settingsScope') === '3' && !ui.get('#staff-refresh').disabled, 'New scope');
    assert.equal(ui.get('#staff-add-form').hidden, true);
    for (const action of ['#staff-add-cancel', '#staff-refresh', '#settings-discard']) {
      if (ui.get('#staff-add-form').hidden) ui.get('#staff-add-toggle').click();
      assert.deepEqual(staffCreation(ui), ['', 'staff', '3']);
      assert.equal(ui.get('#staff-add-organization').disabled, false);
      chooseStaffRole(ui, 'admin');
      ui.edit('#staff-add-organization', '2');
      ui.edit('#staff-add-email', 'draft@example.org');
      ui.get(action).click();
      await until(() => ui.get('#staff-add-email').value === '', action);
      assert.deepEqual(staffCreation(ui), ['', 'staff', '3']);
      assert.equal(ui.get('.settings-save-bar').hidden, true);
    }
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }));

for (const outcome of ['committed', 'uncertain', 'rejected']) {
  test('Staff Access owns intentional Super admin Create through ' + outcome, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const writes = [];
      let available = false;
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/users')) return;
        if (init.method !== 'POST') return writes.length && !available && outcome !== 'rejected'
          ? response(503, { message: 'Roster unavailable' }) : response(200, { users: [] });
        writes.push(JSON.parse(init.body));
        if (outcome === 'uncertain') return response(503, {});
        if (outcome === 'rejected') return response(409, { code: 'identity_already_exists' });
        return response(200, { user: { id: '31', role: 'super_admin', organizationId: 1, active: true, version: 'v1',
          userPrincipalName: 'new@example.org', notificationEmail: 'new@example.org', displayName: null },
          cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => !ui.get('#staff-refresh').disabled, 'Roster ready');
      ui.get('#staff-add-toggle').click();
      chooseStaffRole(ui, 'super_admin');
      ui.edit('#staff-add-email', 'new@example.org');
      ui.get('#staff-add-submit').click();
      const form = ui.get('#settings-form'), status = ui.get('#staff-access-status');
      await until(() => /uncertain|could not be refreshed|already exists/.test(status.textContent), 'Create settled');
      const owned = ['new@example.org', 'super_admin', '1'];
      assert.equal(form.inert, outcome !== 'rejected');
      assert.deepEqual(staffCreation(ui), outcome === 'committed' ? ['', 'staff', '2'] : owned);
      if (outcome === 'rejected') {
        ui.get('#staff-add-cancel').click();
      } else {
        ui.allowDiscard();
        ui.get('#settings-refresh').click();
        await until(() => /Roster unavailable/.test(status.textContent), 'Failed roster verification');
        assert.equal(form.inert, true);
        if (outcome === 'uncertain') assert.deepEqual(staffCreation(ui), owned);
        available = true;
        ui.get('#settings-refresh').click();
        await until(() => !form.inert, 'Verified roster');
      }
      if (ui.get('#staff-add-form').hidden) ui.get('#staff-add-toggle').click();
      assert.deepEqual(staffCreation(ui), ['', 'staff', '2']);
      assert.equal(ui.get('#staff-add-organization').disabled, false);
      assert.deepEqual(writes, [{ email: 'new@example.org', role: 'super_admin', organizationId: 1 }]);
    }));
}

function rosterAccount(version, id = '30') {
  return { id, role: 'staff', active: true, organizationId: 2, userPrincipalName: id + '@example.org',
    notificationEmail: id + '@example.org', displayName: 'Account ' + id + ' ' + version, version };
}

for (const change of ['reentry', 'failed reentry', 'version', 'removal', 'header version', 'header removal',
  'superseded receipt', 'scope', 'pending scope', 'next save']) {
  test('Staff Access checkpoint cleanup after ' + change, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const account = rosterAccount('v1');
      const pending = Promise.withResolvers();
      let users = [account], fail = false, reads = 0;
      const saves = [];
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users')) {
          reads++;
          if (change === 'pending scope' && reads === 2) return response(503, { message: 'Roster unavailable' });
          if (change === 'pending scope' && reads >= 3) return pending.promise;
          if (change === 'superseded receipt' && reads === 2) return response(200, { users: [{ ...users[0], version: 'v3' }] });
          return fail ? response(503, { message: 'Roster unavailable' }) : response(200, { users });
        }
        if (!pathname.endsWith('/users/30')) return;
        const body = JSON.parse(init.body);
        saves.push(body);
        users = [{ ...account, organizationId: body.organizationId, version: 'v' + (saves.length + 1) }];
        return response(200, { user: users[0], cleanup: { rulesDeactivated: saves.length === 1 ? 2 : 5,
          openTitleClaimsCleared: 3, openAdditionalCopyClaimsCleared: 4 } });
      });
      const refresh = ui.get('#staff-refresh'), status = ui.get('#staff-access-status');
      const cleanup = () => ui.get('[data-staff-id="30"] .settings-cleanup-result');
      const save = async library => {
        ui.edit('.settings-staff-row select[aria-label^="Library"]', library);
        const before = reads;
        [...ui.get('.settings-staff-row').querySelectorAll('button')].find(item => item.textContent === 'Save changes').click();
        await until(() => reads > before && /Staff changes saved/.test(status.textContent), 'Reassignment verified');
      };
      const reload = async () => {
        const before = reads;
        refresh.click();
        await until(() => reads > before && !refresh.disabled, 'Roster returned');
      };
      ui.get('#settings-nav-staff').click();
      await until(() => cleanup(), 'Initial roster');
      ui.get('.settings-staff-summary').click();
      await save('3');
      const summary = 'Cleanup: 2 auto-claim rules deactivated; 3 open title claims cleared; 4 open additional-copy claims cleared.';
      if (change === 'superseded receipt') {
        assert.equal(status.textContent, 'Staff changes saved.');
        assert.equal(cleanup().hidden, true);
        assert.equal(saves.length, 1);
        return;
      }
      assert.equal(cleanup().textContent, summary);
      assert.equal(cleanup().hidden, false);
      assert.deepEqual(saves.map(body => [body.version, body.organizationId]), [['v1', 3]]);
      if (change === 'next save') {
        await save('2');
        assert.equal(cleanup().textContent, summary.replace('2 auto', '5 auto'));
        assert.deepEqual(saves.map(body => body.version), ['v1', 'v2']);
        return;
      }
      if (change === 'pending scope') {
        assert.match(status.textContent, /Cleanup: 2.*could not be refreshed/);
        assert.match(visibleStaffNotices(ui, '#settings-view'), /Roster unavailable/);
        selectSettingsScope(ui, '2');
        await until(() => reads === 3, 'Library 2 verification pending');
        assert.equal(ui.get('#settings-scope').value, '2');
        assert.equal(ui.get('#settings-form').inert, true);
        assert.doesNotMatch(status.textContent, /Cleanup|claims cleared/);
        assert.match(status.textContent, /committed|saved/);
        const review = visibleStaffNotices(ui, '#settings-view');
        assert.match(review, /committed|saved/i);
        assert.doesNotMatch(review, /Roster unavailable|Cleanup|claims cleared/);
        available(ui.get('#settings-refresh')).click();
        await until(() => reads === 4, 'Explicit retry supersedes scoped roster');
        assertCheckingStaff(ui);
        assert.doesNotMatch(status.textContent, /reload settings/i);
        pending.resolve(response(200, { users: [] }));
        await until(() => !ui.get('#settings-form').inert, 'Library 2 verification complete');
        assert.equal(status.textContent, '');
        assert.doesNotMatch(visibleStaffNotices(ui, '#settings-view'), /could not be refreshed|reload the roster/i);
        assert.equal(saves.length, 1);
        return;
      } else if (change === 'scope') {
        selectSettingsScope(ui, '3');
        await until(() => reads === 3 && cleanup(), 'Same account in Library 3');
      } else if (change.endsWith('version') || change.endsWith('removal')) {
        const saved = users;
        users = change.endsWith('version') ? [{ ...saved[0], version: 'v3' }] : [];
        if (change.startsWith('header')) {
          ui.get('#settings-refresh').click();
          await until(() => reads === 3 && !refresh.disabled, 'Header Reload accepted the roster');
        } else await reload();
        assert.doesNotMatch(status.textContent, /Cleanup|claims cleared/);
        if (change.endsWith('removal')) assert.equal(cleanup(), null);
        else assert.equal(cleanup().hidden, true);
        users = saved;
        await reload();
      } else {
        ui.get('[data-view="queue"]').click();
        await until(() => !ui.get('#queue-view').hidden, 'Queue');
        fail = change === 'failed reentry';
        ui.get('#settings-view-tab').click();
        if (fail) {
          await until(() => status.textContent === 'Roster unavailable', 'Failed reentry');
          fail = false;
          await reload();
        }
        await until(() => reads >= 3 && cleanup(), 'Account read again');
        assert.equal(ui.get('.settings-staff-summary').getAttribute('aria-expanded'), 'true');
        assert.equal(cleanup().textContent, summary);
      }
      const retained = change.endsWith('reentry');
      assert.equal(cleanup().hidden, !retained);
      assert.equal(cleanup().textContent, retained ? summary : '');
      assert.equal(saves.length, 1);
    }));
}

for (const recovery of ['silent', 'explicit', 'departure', 'validation', 'interrupted', 'interrupted then Cancel', 'late success', 'late failure']) {
  test('Staff Access feedback after failed roster and ' + recovery, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const pending = [];
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (!pathname.endsWith('/users')) return;
        if (++reads === 1) return response(503, { message: 'Roster unavailable' });
        return new Promise(resolve => pending.push(resolve));
      });
      const status = ui.get('#staff-access-status'), refresh = ui.get('#staff-refresh');
      ui.get('#settings-nav-staff').click();
      await until(() => status.textContent === 'Roster unavailable', 'Read failed');
      if (recovery === 'departure') {
        ui.get('#staff-add-toggle').click();
        ui.edit('#staff-add-email', 'discard@example.org');
        ui.allowDiscard();
        ui.get('[data-view="queue"]').click();
        await until(() => !ui.get('#queue-view').hidden, 'Departed');
        ui.get('#settings-view-tab').click();
      } else if (recovery === 'explicit') refresh.click();
      else if (recovery === 'validation' || recovery.startsWith('interrupted')) {
        // An automatic visit keeps the editor available during a replacement read.
        ui.get('#settings-nav-patron').click();
        ui.get('#settings-nav-staff').click();
      }
      else ui.get('#settings-refresh').click();
      await until(() => pending.length === 1, 'Replacement read');
      assert.match(status.textContent, /Roster unavailable/);
      const success = version => response(200, { users: [rosterAccount(version)] });
      if (recovery === 'explicit') {
        pending[0](response(503, { message: 'Still unavailable' }));
        await until(() => status.textContent === 'Still unavailable', 'Failed again');
        refresh.click();
        await until(() => pending.length === 2, 'Explicit retry');
        assert.equal(status.textContent, 'Still unavailable');
      }
      if (recovery === 'validation' || recovery.startsWith('interrupted')) {
        available(ui.get('#staff-add-toggle')).click();
        if (recovery === 'validation') available(ui.get('#staff-add-submit')).click();
        else {
          ui.edit('#staff-add-email', 'keep@example.org');
          pending[0](success('interrupted'));
          await until(() => /Edits changed/.test(status.textContent), 'Interrupted replacement');
          assert.equal(ui.get('.settings-staff-row'), null);
          assert.equal(ui.get('#staff-add-email').value, 'keep@example.org');
          if (recovery === 'interrupted then Cancel') {
            ui.get('#staff-add-cancel').click();
            assert.equal(ui.get('.settings-save-bar').hidden, true);
            assert.equal(refresh.disabled, false);
            assert.doesNotMatch(status.textContent, /save|discard/i);
            assert.match(status.textContent, /not applied/);
          } else ui.allowDiscard();
          ui.get('#settings-refresh').click();
          await until(() => pending.length === 2, 'Retry interrupted load');
        }
      }
      if (recovery.startsWith('late')) {
        const reload = ui.get('#settings-refresh');
        assert.equal(actionable(reload), false);
        reload.dispatchEvent(new ui.dom.window.MouseEvent('click', { bubbles: true }));
        await settle();
        assert.equal(reads, 2);
        available(ui.get('#settings-cancel-loading')).click();
        assert.match(status.textContent, /Roster unavailable/);
        available(reload).click();
        await until(() => pending.length === 2, 'New read after cancellation');
      }
      pending.at(-1)(success('v3'));
      await until(() => ui.get('[data-staff-id="30"]'), 'Accepted roster');
      if (recovery.startsWith('late')) {
        pending[0](recovery === 'late success' ? success('v2') : response(503, { message: 'Late failure' }));
        await settle();
      }
      assert.equal(ui.get('[data-staff-id="30"] input[type="text"]').value, 'Account 30 v3');
      if (recovery === 'validation') assert.equal(status.textContent, 'Email address is required.');
      else {
        assert.equal(status.textContent, '');
        assert.equal(status.className, 'settings-result');
      }
      ui.edit('#staff-add-email', 'next@example.org');
      assert.equal(status.textContent, '');
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }));
}

for (const action of ['Reload', 'row Cancel']) {
  test('Staff Access feedback belongs to the conflicted account through ' + action, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      let reads = 0;
      const versions = [];
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users')) return response(200, { users: [rosterAccount('v' + ++reads), rosterAccount('v1', '31')] });
        if (pathname.endsWith('/users/30')) {
          versions.push(JSON.parse(init.body).version);
          return response(versions.length === 1 ? 409 : 400, { code: versions.length === 1 ? 'stale_version' : 'invalid_staff_user' });
        }
      });
      const status = ui.get('#staff-access-status'), reload = ui.get('#settings-refresh');
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('[data-staff-id="31"]'), 'Both accounts');
      const row = id => ui.get('[data-staff-id="' + id + '"]');
      const button = (id, label) => [...row(id).querySelectorAll('button')].find(item => item.textContent === label);
      const name = '[data-staff-id="30"] input[type="text"]';
      for (const id of ['30', '31']) {
        row(id).querySelector('.settings-staff-summary').click();
        ui.edit('[data-staff-id="' + id + '"] input[type="text"]', 'Draft ' + id);
      }
      const save = button('30', 'Save changes');
      save.click();
      await until(() => /409.*draft/.test(status.textContent), 'Preserving read followed by conflict');
      assert.match(row('30').textContent, /Account 30 v2/);
      assert.equal(save.disabled, true);
      ui.denyDiscard();
      reload.click();
      await until(() => ui.confirms.length === 1, 'Declined discard');
      assert.equal(reads, 2);
      assert.equal(ui.get(name).value, 'Draft 30');
      assert.equal(row('31').querySelector('input[type="text"]').value, 'Draft 31');
      button('31', 'Cancel').click();
      assert.match(status.textContent, /409.*draft/);
      ui.edit(name, 'Account 30 v1');
      assert.doesNotMatch(row('30').textContent + status.textContent, /your draft/i);
      assert.match(row('30').textContent, /changed elsewhere.*Cancel/i);
      assert.match(status.textContent, /409/);
      assert.equal(save.disabled, true);
      ui.edit(name, 'Draft 30');
      if (action === 'Reload') {
        ui.allowDiscard();
        reload.click();
        await until(() => ui.get(name).value === 'Account 30 v3', 'Current account accepted');
      } else button('30', 'Cancel').click();
      assert.equal(status.textContent, '');
      assert.doesNotMatch(row('30').textContent, /draft is retained/);
      ui.edit(name, 'New edit');
      assert.equal(status.textContent, '');
      assert.deepEqual(versions, ['v1']);
      save.click();
      await until(() => /400/.test(status.textContent), 'Explicit new Save rejected');
      assert.deepEqual(versions, ['v1', action === 'Reload' ? 'v3' : 'v2']);
      assert.equal(ui.get(name).value, 'New edit');
    }));
}

function staffDescription(control) {
  return (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)
    .map(id => document.getElementById(id).textContent).join(' ');
}

const staffRow = id => '[data-staff-id="' + id + '"]';
function staffRowButton(id, label) {
  return [...document.querySelectorAll(staffRow(id) + ' button')].find(button => button.textContent === label);
}
const staffWrites = ui => ui.calls.filter(call => postedCommand(call) || ['PUT', 'DELETE'].includes(call.init.method));

function assertEmailCorrections(...emails) {
  const corrections = new Set();
  for (const email of emails) {
    assert.match(staffDescription(email), /Used for sign-in and notifications/);
    assert.match(staffDescription(email), /Email address is required/);
    const ids = email.getAttribute('aria-describedby').split(/\s+/);
    const notices = ids.map(id => document.getElementById(id)).filter(node => /Email address is required/.test(node.textContent));
    assert.equal(notices.length, 1, 'Each email has one correction');
    const [notice] = notices;
    assert.equal(document.querySelectorAll('[id="' + notice.id + '"]').length, 1);
    assert.ok(notice.closest('[role="status"], [aria-live="polite"]'));
    assert.equal(notice.closest('[hidden], [inert], [aria-hidden="true"], [aria-live="off"]'), null);
    corrections.add(notice.id);
  }
  assert.equal(corrections.size, emails.length, 'Each editor owns a distinct correction');
}

const lifecycle = require('./acceptance/helpers/settings-lifecycle-model.cjs');
const lifecycleSeed = Number(process.env.ASAP_LIFECYCLE_SEED || 588);
const staffName = id => staffRow(id) + ' input[type="text"]';
function actionable(control) {
  if (!control?.isConnected || control.matches(':disabled, [aria-disabled="true"]') || control.closest('[hidden], [inert]')) return false;
  // JSDOM does not reflect the inert property into an attribute.
  for (let owner = control; owner; owner = owner.parentElement) {
    if (owner.inert) return false;
  }
  return true;
}
function available(control) {
  assert.ok(actionable(control),
    'Available control: ' + (control?.id || control?.outerHTML));
  return control;
}

const libraryRejections = { organization_inactive: 409, organization_not_library: 400, organization_not_found: 404 };
for (const editor of ['add', 'row']) for (const cause of ['inactive', 'missing', ...Object.keys(libraryRejections), 'role round trip']) {
  test('Settings exploration destination ' + editor + ' ' + cause, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const add = editor === 'add', rejected = libraryRejections[cause];
      const account = rosterAccount('v1'), email = add ? 'create@example.org' : account.userPrincipalName;
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users') && init.method !== 'POST') {
          if (++reads === 2 && !rejected) return response(503, { message: 'Roster unavailable' });
          return response(200, { users: [account] });
        }
        const reason = { inactive: 'organization_inactive', missing: 'organization_not_found' }[cause] || cause;
        if (pathname.includes('/users')) return libraryRejections[reason] && staffWrites(ui).length === 1
          ? response(libraryRejections[reason], { code: reason }) : response(400, { code: 'invalid_staff_user', message: 'Explicit submission' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Roster ready');
      available(ui.get(add ? '#staff-add-toggle' : staffRow('30') + ' .settings-staff-summary')).click();
      if (add) ui.edit('#staff-add-email', email);
      const role = ui.get(add ? '#staff-add-role' : '.settings-staff-row select[aria-label^="Role"]');
      const library = ui.get(add ? '#staff-add-organization' : '.settings-staff-row select[aria-label^="Library"]');
      const submit = add ? ui.get('#staff-add-submit') : staffRowButton('30', 'Save changes');
      const select = (control, value) => {
        available(control).value = value;
        control.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      };
      const targets = () => staffWrites(ui).map(({ url, init }) => {
        const body = JSON.parse(init.body);
        return [init.method, new URL(url, 'https://asap.test').pathname, body.email, body.role, body.organizationId];
      });
      const target = id => [add ? 'POST' : 'PUT', '/api/asap/staff/users' + (add ? '' : '/30'), email, 'admin', id];
      select(role, 'admin');
      select(library, '3');
      if (cause === 'role round trip') {
        select(role, 'super_admin');
        assert.equal(library.value, '1');
        select(role, 'admin');
        assert.equal(library.value, '3', 'Restore the selected library when returning to library access');
      } else {
        if (rejected) available(submit).click();
        else {
          ui.setOrganizations(cause === 'missing' ? defaultOrganizations.slice(0, 2)
            : [...defaultOrganizations.slice(0, 2), libraryOrganization(3, 'Library B', false)]);
          ui.allowDiscard();
          available(ui.get('#settings-discard')).click();
        }
        await until(() => reads === (rejected && rejected !== 409 ? 1 : 2) &&
          !ui.get('#settings-form').inert && !ui.get('#settings-refresh').disabled, 'Draft retained');
        assert.equal(role.value, 'admin');
        if (!rejected) {
          assert.equal(library.value, '3', 'A failed roster cannot install the staged catalog');
          assert.deepEqual(targets(), []);
          available(submit).click();
          await until(() => !ui.get('#settings-form').inert && targets().length, 'Rejected original destination');
        }
        assert.match(staffDescription(library), /select.*library/i);
        if (cause === 'inactive') {
          select(role, 'staff');
          select(role, 'admin');
        }
        available(submit).click();
        assert.deepEqual(targets(), [target(3)], 'No retry before explicit reselection');
        assert.equal(document.activeElement, library);
        assert.match(staffDescription(library), /select.*library/i);
        select(role, 'staff');
        assert.notEqual(library.value, '2');
        select(role, 'admin');
        select(library, '2');
        assert.doesNotMatch(staffDescription(library), /select.*library/i);
        assert.doesNotMatch(ui.get('#staff-access-status').textContent, /select an active library|HTTP 4/i);
      }
      available(submit).click();
      await until(() => /Explicit submission/.test(ui.get('#staff-access-status').textContent), 'Intentional request');
      assert.deepEqual(targets(), [...(cause === 'role round trip' ? [] : [target(3)]), target(cause === 'role round trip' ? 3 : 2)]);
    }));
}

for (const source of ['inactive', 'missing', 'system']) {
  test('Settings exploration saved destination ' + source, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const account = { ...rosterAccount('v1'), ...(source === 'system'
        ? { role: 'super_admin', organizationId: 1 } : { organizationId: 3 }) };
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return response(200, { users: [account] });
        if (pathname.endsWith('/users/30')) return response(400, { code: 'invalid_staff_user', message: 'Metadata attempted' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Roster ready');
      ui.get('.settings-staff-summary').click();
      const role = ui.get('.settings-staff-row select[aria-label^="Role"]');
      const library = ui.get('.settings-staff-row select[aria-label^="Library"]');
      ui.edit(staffName('30'), 'Metadata');
      if (source === 'system') {
        role.value = 'staff';
        role.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      }
      available(staffRowButton('30', 'Save changes')).click();
      if (source === 'inactive') {
        assert.deepEqual(staffWrites(ui).map(call => JSON.parse(call.init.body)), [
          { email: '30@example.org', role: 'staff', organizationId: 3, displayName: 'Metadata', version: 'v1' }]);
      } else {
        assert.equal(staffWrites(ui).length, 0);
        assert.match(staffDescription(library), /select.*library/i);
      }
    }, { organizations: source === 'inactive' ? [...defaultOrganizations.slice(0, 2), libraryOrganization(3, 'B', false)]
      : defaultOrganizations.slice(0, 2) }));
}

function submittedChanges(ui) {
  return staffWrites(ui).map(({ url, init }) => [init.method, new URL(url, 'https://localhost').pathname, JSON.parse(init.body)]);
}

function staffPut(user, displayName, role = user.role) {
  return ['PUT', '/api/asap/staff/users/' + user.id, { version: user.version, email: user.userPrincipalName,
    displayName, role, organizationId: user.organizationId }];
}

for (const owner of ['row', 'add', 'settings']) {
  test('Settings exploration boundary clean replacement ' + owner, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const gate = Promise.withResolvers(), started = Promise.withResolvers();
      const original = rosterAccount('v1');
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method !== 'GET') return response(400, { code: owner === 'settings' ? 'settings_invalid' : 'invalid_staff_user', message: 'Explicit retry' });
        if (pathname.endsWith('/users') && !reads++) return response(200, { users: [original] });
        if (pathname.endsWith(owner === 'settings' ? '/settings' : '/users')) {
          started.resolve();
          return gate.promise;
        }
      });
      const staff = owner !== 'settings', add = owner === 'add';
      ui.get(staff ? '#settings-nav-staff' : '#settings-nav-patron').click();
      if (staff) {
        await until(() => ui.get('.settings-staff-summary'), 'Initial roster');
        ui.get(add ? '#staff-add-toggle' : '.settings-staff-summary').click();
      }
      const field = add ? '#staff-add-email' : staff ? staffName('30') : '#patron-login-note';
      const baseline = ui.get(field).value, value = add ? 'next@example.org' : 'Replacement';
      ui.edit(field, value);
      ui.allowDiscard();
      ui.get(staff ? '#staff-refresh' : '#settings-discard').click();
      await until(() => !actionable(ui.get(field)), 'Draft owned by the explicit read');
      await started.promise;
      // Simulate queued input even under inert. Equal values cannot renew stale consent.
      ui.edit(field, baseline);
      assert.equal(protectedUnload(ui), false);
      ui.edit(field, value);
      gate.resolve(response(200, staff ? { users: [rosterAccount('v2')] } : { ...settingsSnapshot('system'), version: 'settings-v2' }));
      await until(() => !ui.get('#staff-refresh').disabled && !ui.get('#settings-refresh').disabled, 'Read settled');
      assert.equal(ui.get(field).value, value);
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.equal(protectedUnload(ui), true);
      assert.deepEqual(submittedChanges(ui), []);
      if (!staff) return;
      available(add ? ui.get('#staff-add-submit') : staffRowButton('30', 'Save changes')).click();
      await until(() => staffWrites(ui).length && !ui.get('#settings-form').inert, 'Explicit Save');
      assert.deepEqual(submittedChanges(ui), [add
        ? ['POST', '/api/asap/staff/users', { email: value, role: 'staff', organizationId: 2 }]
        : staffPut(original, value)]);
    }));
}

for (const change of ['identical explicit', 'clean peer', 'absence and return']) {
  test('Settings exploration boundary decision ' + change, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const gate = Promise.withResolvers(), original = rosterAccount('v1');
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return ++reads === 2 ? gate.promise :
          response(200, { users: [reads === 1 ? original : rosterAccount('v2')] });
        if (pathname.includes('/users/')) return response(400, { code: 'invalid_version' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Initial account');
      ui.get('.settings-staff-summary').click();
      if (change === 'identical explicit') ui.get('#staff-refresh').click();
      else {
        ui.get('#settings-nav-patron').click();
        ui.get('#settings-nav-staff').click();
      }
      await until(() => reads === 2, 'Roster pending');
      require('./helpers/confirmation.cjs').answerConfirmations(window, () => null);
      staffRowButton('30', 'Deactivate').click();
      if (change === 'identical explicit') {
        assert.ok(!ui.get('#confirmation-dialog')?.open, 'No decision during destructive refresh');
        assert.equal(actionable(staffRowButton('30', 'Deactivate')), false);
        gate.resolve(response(200, { users: [original] }));
        await until(() => actionable(staffRowButton('30', 'Deactivate')), 'Explicit read complete');
        staffRowButton('30', 'Deactivate').click();
      }
      await until(() => ui.get('#confirmation-dialog')?.open, 'Decision open');
      const absent = change === 'absence and return';
      gate.resolve(response(200, { users: absent ? [] : change === 'clean peer' ? [original, rosterAccount('p1', '31')] : [original] }));
      await until(() => !ui.get('#staff-refresh').disabled, 'Roster accepted');
      const status = ui.get('#staff-access-status');
      if (absent) {
        await until(() => /no longer/i.test(status.textContent), 'Absence explained');
        assert.deepEqual(submittedChanges(ui), []);
        ui.get('#settings-refresh').click();
        await until(() => ui.get(staffName('30'))?.value === 'Account 30 v2', 'Account returned');
        assert.doesNotMatch(status.textContent, /no longer/i);
        ui.get('.settings-staff-summary').click();
        staffRowButton('30', 'Deactivate').click();
      }
      await settle();
      assert.equal(ui.get('#confirmation-dialog').open, true, 'Current decision remains open');
      ui.get('#confirmation-dialog .form-actions button:last-child').click();
      await until(() => staffWrites(ui).length && !ui.get('#settings-form').inert, 'Explicit action');
      assert.deepEqual(submittedChanges(ui), [['DELETE', '/api/asap/staff/users/30', { version: absent ? 'v2' : 'v1' }]]);
    }));
}

test('Settings exploration review incomplete configuration preserves edits', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    ui.edit('#patron-login-note', 'Keep this note');
    ui.allowDiscard();
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/settings')) return;
      reads++;
      return response(200, { orgId: 'system', version: 'v2',
        stored: { systemSettings: settingsSnapshot('system').stored.systemSettings } });
    });
    available(ui.get('#settings-discard')).click();
    await until(() => reads && !ui.get('#settings-form').inert, 'Incomplete configuration rejected');
    assert.equal(ui.get('#patron-login-note').value, 'Keep this note');
    assert.equal(ui.get('#settings-version').value, 'settings-v1');
    assert.match(visibleStaffNotices(ui, '#settings-view'), /settings.*incomplete/i);
    assert.equal(reads, 1);
    assert.deepEqual(submittedChanges(ui), []);
  }));

const rejectionTemplate = { id: '888', version: 'v11', organizationId: '1', templateKey: 'rejection:blocked',
  displayName: 'Blocked', subject: 'Title', body: 'Hello', enabled: true, isCustom: false };

function libraryDefinitions(data) {
  const formats = [['7', 'good', 'Good'], ['8', 'lost', 'Lost']].map(([id, code, label], index) => ({
    id, code, label, ownerOrganizationId: '2', version: 'f' + id, sortOrder: 10 * (index + 1),
    isEnabled: true, overridden: false, customFields: {}
  }));
  data.stored.libraryOverride.formats = formats.map(format => ({ ...format, kind: 'custom' }));
  data.stored.formats = formats;
  data.effective.formats = structuredClone(formats);
  const fields = [
    { id: '10', key: 'good', type: 'text', label: 'Good', helpText: null, enabled: true, sortOrder: 10, options: [] },
    { id: '11', key: 'lost', type: 'select', label: 'Lost', helpText: 'Choose', enabled: true, sortOrder: 20,
      options: [{ id: 'a', label: 'A', enabled: true, sortOrder: 10 }, { id: 'b', label: 'B', enabled: false, sortOrder: 20 }] },
    { id: '9007199254740993', key: 'old', type: 'text', label: 'Old', helpText: null, enabled: false, sortOrder: 30, options: [] }
  ];
  data.stored.customFields = fields;
  data.effective.customFields = structuredClone(fields.slice(0, 2));
  data.effective.customFields[1].options.pop();
}

function libraryTemplates(stored, sourceTemplateId = '901', custom = false) {
  const first = { ...rejectionTemplate, id: '901', templateKey: 'rejection:first', displayName: 'First' };
  stored.configuredSystem.templates = [first, { ...first, id: '902', templateKey: 'rejection:second', displayName: 'Second' }];
  const override = { ...first, id: '903', version: 'override-v1', organizationId: '2', sourceTemplateId,
    displayName: 'Library First', subject: 'Library First subject', body: null };
  stored.libraryOverride.templates = [override];
  if (custom) stored.libraryOverride.templates.push({ ...override, id: '904', version: 'custom-v1', isCustom: true,
    sourceTemplateId: null, subject: 'Owned subject', body: 'Owned body' });
  stored.templates = structuredClone([...stored.configuredSystem.templates, ...stored.libraryOverride.templates]);
}

function libraryRules(stored, effective, code = 'good') {
  const branch = { id: '10', key: 'branch', type: 'text', label: 'Branch', enabled: true, options: [] };
  stored.customFields = [branch];
  effective.customFields = [{ ...branch }];
  const rule = { mode: 'required', labelOverride: 'Preferred branch' };
  stored.formatRules = [{ code, customFields: { branch: rule } }];
  effective.formats[0].customFields = { branch: { ...rule } };
}

test('Settings exploration consistency deliberate rule edit preserves stored and inherited requirements', () => {
  const data = settingsSnapshot('2');
  libraryDefinitions(data);
  const { stored, effective } = data;
  stored.customFields[1].options[0].enabled = false;
  effective.customFields[1].options = [];
  const extra = { ...stored.customFields[0], id: '12', key: '__proto__', label: 'Branch', sortOrder: 40 };
  stored.customFields.push(extra);
  effective.customFields.push({ ...extra });
  const branch = { mode: 'required', labelOverride: 'Preferred\nbranch' };
  stored.formatRules = [{ code: 'good', customFields: {
    lost: { mode: 'required', labelOverride: 'Choose' }, old: { mode: 'optional', labelOverride: 'History' }, ['__proto__']: branch
  } }];
  Object.assign(stored.formats[0], { ownerOrganizationId: '1', overridden: true, authorMode: 'required', authorLabel: '  ' });
  stored.configuredSystem.formats = [{ ...stored.libraryOverride.formats[0], ownerOrganizationId: '1', kind: 'system',
    version: 'system-version', authorMode: 'optional', authorLabel: 'Creator' }];
  stored.libraryOverride.formats[0] = { kind: 'systemOverride', id: '8', materialFormatId: '7', ownerOrganizationId: '1',
    code: null, version: 'f7', authorMode: 'required', authorLabel: '  ' };
  Object.assign(effective.formats[0], { ownerOrganizationId: '1', overridden: true,
    author: { mode: 'required', label: 'Author' }, customFields: { lost: { mode: 'optional', labelOverride: 'Choose' }, ['__proto__']: branch } });
  return fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    assert.equal(ui.get('#settings-version').value, 'settings-v1');
    ui.edit('[data-rule-code="lost"] [data-custom-rule-key="good"] select', 'optional');
    available(ui.get('#settings-save')).click();
    await until(() => staffWrites(ui).length && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Rule edit');
    const hidden = { mode: 'hidden', labelOverride: null };
    assert.deepEqual(submittedChanges(ui), [['POST', '/api/asap/staff/settings', {
      orgId: '2', version: 'settings-v1', workflow: {}, patron: {}, email: {}, formatRules: [
        { code: 'good', pinOverrides: true, customFields: { good: hidden, lost: { mode: 'required', labelOverride: 'Choose' },
          old: { mode: 'optional', labelOverride: 'History' }, ['__proto__']: branch } },
        { code: 'lost', customFields: { good: { mode: 'optional', labelOverride: null }, lost: hidden, old: hidden, ['__proto__']: hidden } }
      ]
    }]]);
  }, { api: ({ pathname, init }) => pathname.endsWith('/settings')
    ? init.method === 'POST' ? response(400, { code: 'settings_invalid' }) : response(200, data) : undefined });
});

const withoutLibraryA = defaultOrganizations.filter(row => row.id !== 2);
function incompleteLibraryReview() {
  const data = settingsSnapshot('2', withoutLibraryA);
  data.organization = settingsSnapshot('2').organization;
  return data;
}

test('Settings projection rejects contradictory library identity on entry', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    assert.equal(ui.get('#settings-version').value, '');
    assert.equal(ui.get('#settings-form').hidden, true);
    assert.deepEqual(staffWrites(ui), []);
  }, { api: ({ pathname }) => pathname.endsWith('/settings')
    ? response(200, { ...settingsSnapshot('2'), organization: settingsSnapshot('3').organization }) : undefined }));

test('Settings projection rejects a missing library on entry', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    assert.equal(ui.get('#settings-version').value, '');
    assert.equal(ui.get('#settings-form').hidden, true);
    submitForm(ui, ui.get('#settings-form'));
    await settle();
    assert.deepEqual(staffWrites(ui), []);
  }, { organizations: withoutLibraryA, api: ({ pathname }) => pathname.endsWith('/settings')
    ? response(200, incompleteLibraryReview()) : undefined }));

for (const prepared of [false, true]) {
  test('Settings projection retains ' + (prepared ? 'scope draft' : 'Profile') + ' on wrong library', () =>
    fixture('?stage=settings&settingsScope=' + (prepared ? 'system' : '2') + '#settings-patron', async ui => {
      if (prepared) {
        ui.edit('#patron-login-note', 'Keep me');
        ui.allowDiscard();
      } else {
        ui.get('[data-view="profile"]').click();
        await until(() => !ui.get('#profile-view').hidden, 'Profile');
      }
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (!pathname.endsWith('/settings')) return;
        const data = ++reads === 2 ? incompleteLibraryReview() : settingsSnapshot('2');
        data.version = 'review2';
        if (reads === 1) data.organization = settingsSnapshot('3').organization;
        return response(200, data);
      });
      const enter = () => prepared ? selectSettingsScope(ui, '2') : ui.get('[data-view="settings"]').click();
      for (const [index, rows] of [defaultOrganizations, withoutLibraryA].entries()) {
        ui.setOrganizations(rows);
        enter();
        await until(() => reads === index + 1, 'Read attempted');
        await settle();
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        if (prepared) {
          assert.equal(ui.get('#settings-scope').value, 'system');
          assert.equal(ui.get('#patron-login-note').value, 'Keep me');
        } else assert.equal(ui.get('#profile-view').hidden, false);
      }
      ui.setOrganizations(defaultOrganizations);
      enter();
      await until(() => ui.get('#settings-version').value === 'review2', 'Matching scope accepted');
      if (prepared) assert.equal(ui.confirms.length, 3);
      assert.deepEqual(staffWrites(ui), []);
    }));
}

for (const role of ['super_admin', 'admin']) {
  test('Settings projection retains uncertain Save through incomplete library review for ' + role, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method === 'POST') return response(503, {});
        if (!pathname.endsWith('/settings')) return;
        return response(200, { ...(++reads <= 2 ? incompleteLibraryReview() : settingsSnapshot('2')), version: 'review2' });
      });
      const save = (version, loginNote) => ['POST', '/api/asap/staff/settings',
        { orgId: '2', version, workflow: {}, patron: { loginNote }, email: {} }];
      ui.edit('#patron-login-note', 'My draft');
      available(ui.get('#settings-save')).click();
      await until(() => /uncertain/i.test(ui.get('#settings-save-title').textContent), 'Uncertain Save');
      ui.allowDiscard();
      const wrongKind = defaultOrganizations.map(row => row.id === 2 ? { ...row, organizationCodeId: 3 } : row);
      for (const [index, rows] of [withoutLibraryA, defaultOrganizations, withoutLibraryA, wrongKind].entries()) {
        ui.setOrganizations(rows);
        available(ui.get('#settings-refresh')).click();
        await until(() => reads === index + 1 && !ui.get('#settings-refresh').disabled, 'Incomplete review');
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        assert.equal(ui.get('#settings-scope').value, '2');
        assert.equal(ui.get('#patron-login-note').value, 'My draft');
        assert.equal(ui.get('#settings-form').inert, true);
        assert.match(ui.get('#settings-save-title').textContent, /uncertain/i);
        submitForm(ui, ui.get('#settings-form'));
        await settle();
        assert.deepEqual(submittedChanges(ui), [save('settings-v1', 'My draft')]);
      }
      ui.setOrganizations(role === 'admin' ? [defaultOrganizations[1]] : defaultOrganizations);
      available(ui.get('#settings-refresh')).click();
      await until(() => !ui.get('#settings-form').inert, 'Complete library review');
      ui.edit('#patron-login-note', 'New intent');
      available(ui.get('#settings-save')).click();
      await until(() => staffWrites(ui).length === 2, 'Reviewed Save');
      assert.deepEqual(submittedChanges(ui), [save('settings-v1', 'My draft'), save('review2', 'New intent')]);
    }, { role, staff: { organizationId: role === 'admin' ? 2 : 1 } }));
}

test('Settings projection rejects Save when the selector no longer matches accepted library', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    ui.edit('#patron-login-note', 'New intent');
    for (const value of ['', 'system', '3']) {
      ui.get('#settings-scope').value = value;
      submitForm(ui, ui.get('#settings-form'));
      await settle();
      assert.deepEqual(submittedChanges(ui), []);
    }
    ui.get('#settings-scope').value = '2';
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/session')) ui.get('#settings-scope').value = '';
      if (init.method === 'POST') return response(503, {});
    });
    available(ui.get('#settings-save')).click();
    await until(() => !ui.get('#settings-scope').value && !ui.get('#settings-form').inert, 'Scope lost during preparation');
    assert.deepEqual(submittedChanges(ui), []);
    ui.setApi(({ init }) => init.method === 'POST' ? response(503, {}) : undefined);
    ui.get('#settings-scope').value = '2';
    available(ui.get('#settings-save')).click();
    await until(() => staffWrites(ui).length === 1, 'Accepted Save');
    assert.deepEqual(submittedChanges(ui), [['POST', '/api/asap/staff/settings',
      { orgId: '2', version: 'settings-v1', workflow: {}, patron: { loginNote: 'New intent' }, email: {} }]]);
  }, { staff: { tenantId: 'preparation', authenticationEmail: 'admin@example.org' } }));

for (const [name, target] of [['Library A renamed', 'Library A renamed'], ['   ', 'Library 2']]) {
  test('Settings projection protects uncertain Save until Reset consent matches ' + target, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method === 'POST') return response(503, {});
        if (!pathname.endsWith('/settings')) return;
        const data = settingsSnapshot('2');
        data.version = 'review2';
        if (++reads === 1) data.organization = settingsSnapshot('3').organization;
        else data.organization.name = name;
        return response(200, data);
      });
      ui.edit('#patron-login-note', 'My draft');
      available(ui.get('#settings-save')).click();
      await until(() => /uncertain/i.test(ui.get('#settings-save-title').textContent), 'Uncertain Save');
      ui.allowDiscard();
      available(ui.get('#settings-refresh')).click();
      await until(() => reads === 1 && !ui.get('#settings-refresh').disabled, 'Wrong organization');
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.equal(ui.get('#settings-form').inert, true);
      assert.equal(ui.get('#patron-login-note').value, 'My draft');
      assert.equal(ui.get('#settings-reset-trigger').disabled, true);
      available(ui.get('#settings-refresh')).click();
      await until(() => !ui.get('#settings-form').inert, 'Matching organization');
      assert.equal(ui.get('#settings-scope').value, '2');
      let consent;
      require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, (_, dialog) => {
        consent = dialog.textContent;
        return true;
      });
      ui.get('#settings-reset-trigger').click();
      ui.get('#settings-reset').click();
      await until(() => staffWrites(ui).length === 2, 'Reset dispatched');
      assert.ok(consent.includes('Reset all inherited overrides for ' + target + '?'));
      assert.equal(ui.get('#settings-save-scope').textContent, target);
      assert.equal(staffWrites(ui)[1].url, '/api/asap/staff/settings/reset?organizationId=2');
      assert.deepEqual(submittedChanges(ui)[1], ['POST', '/api/asap/staff/settings/reset', { version: 'review2' }]);
    }));
}

for (const custom of [false, true]) {
  test('Settings projection rejects conflicting template content for ' + (custom ? 'custom' : 'override'), () => {
    const id = custom ? '904' : '903';
    const data = settingsSnapshot('2');
    libraryTemplates(data.stored, '901', true);
    const copies = [data.stored.templates, data.stored.libraryOverride.templates].map(rows => rows.find(row => row.id === id));
    for (const row of copies) row.body = 'Old notice';
    let reads = 0;
    return fixture('?stage=settings&settingsScope=2#settings-templates', async ui => {
      const field = '[data-template-id="' + id + '"] .template-body';
      const post = (version, body) => ['POST', '/api/asap/staff/settings', {
        orgId: '2', version, workflow: {}, patron: {}, email: {}, templates: [
          { templateKey: 'rejection:first', ...(custom ? { isCustom: true } : { sourceTemplateId: '901' }), body }
        ]
      }];
      ui.edit(field, 'Approved notice');
      available(ui.get('#settings-save')).click();
      await until(() => /uncertain/i.test(ui.get('#settings-save-title').textContent), 'Uncertain template Save');
      data.version = 'settings-v2';
      for (const row of copies) Object.assign(row, { version: 'row-v2', body: 'Approved notice' });
      ui.allowDiscard();
      for (const [key, wrong] of [['body', 'Old notice'], ['subject', 'Old subject'], ['subject', '']]) {
        const original = copies[0][key];
        copies[0][key] = wrong;
        const before = reads;
        available(ui.get('#settings-refresh')).click();
        await until(() => reads > before && !ui.get('#settings-refresh').disabled, 'Reviewed ' + key);
        assert.equal(ui.get('#settings-form').inert, true);
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        assert.equal(ui.get(field).value, 'Approved notice');
        assert.deepEqual(submittedChanges(ui), [post('settings-v1', 'Approved notice')]);
        copies[0][key] = original;
      }
      // Only an override can inherit blank or null raw content.
      for (const rows of [data.stored.templates, data.stored.libraryOverride.templates]) {
        rows.find(row => row.id === '903').subject = custom ? '' : null;
      }
      available(ui.get('#settings-refresh')).click();
      await until(() => !ui.get('#settings-form').inert, 'Complete copies accepted');
      assert.equal(ui.get(field).value, 'Approved notice');
      ui.edit(field, ui.get(field).value + '!');
      available(ui.get('#settings-save')).click();
      await until(() => staffWrites(ui).length === 2, 'Deliberate template edit');
      assert.deepEqual(submittedChanges(ui), [post('settings-v1', 'Approved notice'), post('settings-v2', 'Approved notice!')]);
    }, { api: ({ pathname, init }) => {
      if (!pathname.endsWith('/settings')) return;
      if (init.method === 'POST') return response(503, {});
      reads++;
      return response(200, structuredClone(data));
    } });
  });
}

for (const sync of [false, true]) {
  test('Settings projection provider refusal permits deliberate retry ' + (sync ? 'sync' : 'eligibility'), () =>
    fixture(sync ? '?stage=settings&settingsScope=system#settings-polaris' : '?stage=settings&settingsScope=2#settings-workflow', async ui => {
      const button = ui.get(sync ? '#btn-sync-organizations' : '#settings-save');
      if (!sync) {
        ui.get('#patron-code-eligibility-enabled').click();
        ui.edit('#patron-code-picker', 'Adult');
        ui.get('#patron-code-options [role="option"]').click();
      }
      const expected = sync ? ['POST', '/api/asap/staff/organizations/sync', {}] : ['POST', '/api/asap/staff/settings', {
        orgId: '2', version: 'settings-v1', workflow: { patronCodeEligibilityEnabled: true, allowedPatronCodeIds: [1] },
        patron: {}, email: {}
      }];
      let code = sync ? 'polaris_unavailable' : 'patron_codes_unavailable';
      ui.setApi(({ init }) => init.method === 'POST' ? response(502, { code, message: 'Provider refused', data: null }) : undefined);
      available(button).click();
      await until(() => staffWrites(ui).length && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Provider refusal');
      assert.deepEqual(submittedChanges(ui), [expected]);
      assert.match(ui.get(sync ? '#organizations-sync-result' : '#settings-message').textContent, /Provider refused/);
      if (!sync) assert.ok(ui.get('#patron-codes-editor [data-code-id="1"]'));
      code = sync ? 'patron_codes_unavailable' : 'polaris_unavailable';
      available(button).click();
      await until(() => staffWrites(ui).length === 2 && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Wrong provider');
      assert.equal(ui.get('#settings-form').inert, true);
      button.click();
      await settle();
      assert.deepEqual(submittedChanges(ui), [expected, expected]);
    }, { api: ({ pathname }) => pathname.endsWith('/patron-codes') ? response(200, { data: [{ id: 1, description: 'Adult' }] }) : undefined }));
}

for (const [status, code] of [[429, 'temporary_error'], [409], [429, 'email_test_cooldown'], [409, 'email_test_configuration_changed']]) {
  test('Settings projection email attempt ' + (code || 'empty conflict'), () =>
    fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
      const send = ui.get('#settings-email-test [data-email-test="send"]');
      const feedback = ui.get('#settings-email-test [data-email-test="result"]');
      const key = 'asap.staff.email-test.' + encodeURIComponent(actorKey(ui.readStaff())) + '.1';
      const stored = () => JSON.parse(ui.dom.window.sessionStorage.getItem(key));
      const operations = [], observations = [];
      ui.setApi(({ pathname, parsed, init }) => {
        if (!pathname.endsWith('/email-operations/test')) return;
        const operationId = parsed.searchParams.get('operationId');
        if (init.method === 'GET') {
          observations.push(operationId);
          return response(200, { code: 'ok', data: { id, organizationId: 1, operationId, status: 'sent',
            sentUtc: '2026-11-01T06:01:00Z', deliveryClass: 'operational_test', deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } });
        }
        operations.push(operationId);
        return response(status, code ? { code, data: code === 'email_test_cooldown' ? { retryAfterSeconds: 21 } : null } : null);
      });
      await until(() => !send.disabled, 'Saved email ready');
      send.click();
      await until(() => operations.length && !/Requesting/.test(feedback.textContent), 'Test settled');
      const attempt = stored();
      const intent = { configurationVersion: 'A'.repeat(64), intendedDeliveryMode: 'postmark' };
      assert.match(operations[0], /^[\da-f]{8}-[\da-f-]{27}$/i);
      assert.equal(attempt.operationId, operations[0]);
      assert.equal(attempt.configurationVersion, intent.configurationVersion);
      assert.equal(attempt.intendedDeliveryMode, intent.intendedDeliveryMode);
      assert.deepEqual(submittedChanges(ui), [['POST', '/api/asap/staff/email-operations/test', intent]]);
      const cooldown = code === 'email_test_cooldown';
      if (cooldown || code === 'email_test_configuration_changed') {
        assert.equal(attempt.pending, false);
        assert.equal(attempt.rejected, true);
        assert.equal(attempt.rejectionCode, code);
        assert.equal(send.disabled, !cooldown);
        assert.match(feedback.textContent, cooldown ? /Wait 21 seconds/ : /account changed/);
        return;
      }
      send.dispatchEvent(new ui.dom.window.Event('click'));
      await settle();
      assert.deepEqual(operations, [attempt.operationId]);
      assert.equal(attempt.pending, true);
      assert.equal(attempt.rejected, undefined);
      assert.equal(send.disabled, true);
      assert.match(feedback.textContent, /outcome is unconfirmed/);
      assert.ok(feedback.textContent.includes(attempt.operationId));
      assert.deepEqual(stored(), attempt);
      assert.deepEqual(observations, []);
      available(ui.get('#settings-email-test [data-email-test="operations"]')).click();
      await until(() => stored().status === 'sent' && !ui.get('#send-test-email').disabled, 'Original intent observed');
      assert.ok(observations.length > 0);
      assert.deepEqual([...new Set(observations)], [attempt.operationId]);
      assert.equal(stored().operationId, attempt.operationId);
      assert.equal(stored().pending, false);
      assert.deepEqual(operations, [attempt.operationId]);
    }));
}

test('Settings projection System Save recognizes the promotion lookup refusal', () =>
  fixture('?stage=settings&settingsScope=system#settings-workflow', async ui => {
    ui.get('#promotion-toms-chips [data-tom-code="ebk"] button').click();
    available(ui.get('#settings-save')).click();
    await until(() => staffWrites(ui).length && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Promotion refusal');
    assert.deepEqual(submittedChanges(ui)[0][2].workflow.excludedPromotionToms, ['aeb']);
    assert.match(ui.get('#settings-message').textContent, /Promotion lookup failed/);
    available(ui.get('#settings-save'));
  }, { api: ({ pathname, init }) => {
    if (pathname.endsWith('/promotion-toms')) return response(200, { data: promotionTomChoices });
    if (pathname.endsWith('/settings') && init.method === 'POST') {
      return response(502, { code: 'polaris_unavailable', message: 'Promotion lookup failed' });
    }
    if (pathname.endsWith('/settings')) return response(200, tomSettingsSnapshot('system'));
  } }));


test('Settings exploration consistency same-key custom and override use distinct targets', () => {
  const data = settingsSnapshot('2');
  libraryTemplates(data.stored, '901', true);
  return fixture('?stage=settings&settingsScope=2#settings-templates', async ui => {
    assert.equal(ui.get('#settings-version').value, 'settings-v1');
    const inherited = '[data-template-id="903"]';
    const custom = '[data-template-id="904"]';
    assert.equal(ui.get(inherited).dataset.templateVersion, 'override-v1');
    assert.equal(ui.get(custom).dataset.templateVersion, 'custom-v1');
    ui.get(inherited + ' [data-template-item-status] .settings-use-system').click();
    ui.edit(custom + ' .template-subject', 'Updated owned subject');
    available(ui.get('#settings-save')).click();
    await until(() => staffWrites(ui).length && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Mixed template Save');
    assert.deepEqual(submittedChanges(ui), [['POST', '/api/asap/staff/settings', {
      orgId: '2', version: 'settings-v1', workflow: {}, patron: {}, email: {}, templates: [
        { templateKey: 'rejection:first', sourceTemplateId: '901', reset: true },
        { templateKey: 'rejection:first', isCustom: true, subject: 'Updated owned subject' }
      ]
    }]]);
  }, { api: ({ pathname, init }) => pathname.endsWith('/settings')
    ? init.method === 'POST' ? response(400, { code: 'settings_invalid' }) : response(200, data) : undefined });
});

for (const domain of ['formats', 'fields', 'origins', 'lineage', 'rules']) {
  test('Settings exploration consistency ' + domain, () => {
    const scope = domain === 'origins' ? 'system' : '2';
    return fixture('?stage=settings&settingsScope=' + scope + '#settings-patron', async ui => {
      const origins = ['https://catalog.example.org'];
      let corrupt, reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method === 'POST') return domain === 'formats'
          ? response(200, { code: 'saved', data: { orgId: scope, version: 'v3' } }) : response(400, { code: 'settings_invalid' });
        if (init.method === 'DELETE') return response(403, { code: 'staff_scope_forbidden' });
        if (!pathname.endsWith('/settings')) return;
        reads++;
        const data = settingsSnapshot(scope);
        data.version = 'settings-v2';
        if (scope === '2') libraryDefinitions(data);
        if (domain === 'lineage') libraryTemplates(data.stored);
        if (domain === 'rules') libraryRules(data.stored, data.effective);
        data.stored.origins = [...origins];
        data.stored.systemSettings.patronEmbedAllowedOrigins = [...origins];
        corrupt?.(data.stored, data.effective);
        return response(200, data);
      });
      const invalid = {
        lineage: [
          stored => { stored.configuredSystem.templates[0].sortOrder = 90; },
          stored => { stored.libraryOverride.templates[0].enabled = false; },
          stored => { stored.libraryOverride.templates[0].body = ''; },
          stored => libraryTemplates(stored, '902'),
          stored => libraryTemplates(stored, '903'),
          stored => libraryTemplates(stored, '999'),
          stored => {
            for (const rows of [stored.templates, stored.configuredSystem.templates]) {
              rows[1].templateKey = 'Rejection:First';
            }
          },
          stored => {
            libraryTemplates(stored, '901', true);
            for (const rows of [stored.templates, stored.libraryOverride.templates]) {
              rows.push({ ...rows.at(-1), id: '905', templateKey: 'Rejection:First' });
            }
          },
          stored => {
            for (const list of [stored.templates, stored.configuredSystem.templates, stored.libraryOverride.templates]) {
              for (const row of list) row.templateKey = row.id === '901' ? 'suggestion_submitted' : 'rejected';
            }
          },
          stored => {
            for (const list of [stored.templates, stored.libraryOverride.templates]) {
              list.find(row => row.id === '903').isCustom = true;
            }
          }
        ],
        rules: [
          stored => { stored.formatRules[0].code = 'lost'; },
          stored => { stored.formatRules[0].customFields.branch.mode = 'optional'; },
          (_, effective) => { effective.formats[0].customFields.branch.labelOverride = null; },
          (stored, effective) => {
            stored.formatRules[0].customFields.branch = { mode: 'required', label: 'Other branch' };
            effective.formats[0].customFields.branch.labelOverride = null;
          },
          stored => { stored.formatRules = []; },
          (_, effective) => { effective.formats[0].customFields = {}; },
          (_, effective) => { effective.formats[1].title = { mode: 'optional', label: 'Title' }; },
          stored => { stored.formats[1].titleLabel = 'Different'; }
        ],
        formats: [
          (_, effective) => Object.assign(effective.formats[1], { id: '7', version: 'f7' }),
          (_, effective) => { [effective.formats[0].code, effective.formats[1].code] = ['lost', 'good']; },
          stored => { stored.formats[0].code = 'different'; },
          (stored, effective) => { stored.formats.pop(); effective.formats.pop(); },
          stored => { stored.libraryOverride.formats[1].id = '7'; }
        ],
        fields: [
          stored => { [stored.customFields[0].label, stored.customFields[1].label] = ['Lost', 'Good']; },
          stored => { stored.customFields[1].options[0].label = 'B'; },
          stored => { stored.customFields.splice(1, 1); },
          stored => { stored.customFields[1].options.shift(); },
          (_, effective) => { effective.customFields[1].id = '10'; },
          (_, effective) => { effective.customFields[1].options[0].id = 'b'; },
          (_, effective) => { effective.customFields.pop(); }
        ],
        origins: [
          stored => { delete stored.systemSettings.patronEmbedAllowedOrigins; },
          stored => { stored.systemSettings.patronEmbedAllowedOrigins = 'invalid'; },
          stored => { stored.systemSettings.patronEmbedAllowedOrigins = []; }
        ]
      };
      ui.edit('#patron-login-note', 'Keep draft');
      ui.allowDiscard();
      const discard = async () => {
        const before = reads;
        available(ui.get('#settings-discard')).click();
        await until(() => reads > before && !ui.get('#settings-form').inert, 'Discard settled');
        assert.equal(reads, before + 1);
      };
      for (corrupt of invalid[domain]) {
        await discard();
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        assert.equal(ui.get('#patron-login-note').value, 'Keep draft');
        assert.match(ui.get('#settings-message').textContent, /malformed|incomplete/i);
        assert.deepEqual(staffWrites(ui), []);
      }
      corrupt = null;
      await discard();
      assert.equal(ui.get('#settings-version').value, 'settings-v2');
      const expected = { orgId: scope, version: 'settings-v2', workflow: {}, patron: {}, email: {} };
      if (domain === 'lineage') {
        const subject = '[data-template-id="903"] .template-subject';
        assert.equal(ui.get(subject).value, 'Library First subject');
        ui.edit(subject, 'Updated subject');
        expected.templates = [{ templateKey: 'rejection:first', sourceTemplateId: '901', subject: 'Updated subject' }];
      } else if (domain === 'rules') {
        ui.edit('[data-rule-code="lost"] [data-format-label="title"]', 'Another title');
        expected.formatRules = [
          { code: 'good', customFields: { branch: { mode: 'required', labelOverride: 'Preferred branch' } } },
          { code: 'lost', title: { label: 'Another title' },
            customFields: { branch: { mode: 'hidden', labelOverride: null } } }
        ];
      } else if (domain === 'formats') {
        const row = ui.get('[data-format-code="lost"]');
        assert.equal(row.querySelector('[data-material-field="label"]').value, 'Lost');
        available(row.querySelector('[data-row-action="delete"]')).click();
        expected.formats = [{ id: '7', code: 'good', version: 'f7', ownerOrganizationId: 2 }];
      } else if (domain === 'fields') {
        ui.edit('[data-field-key="good"] [data-custom-field="label"]', 'Renamed');
        const complete = settingsSnapshot('2');
        libraryDefinitions(complete);
        expected.customFields = complete.stored.customFields;
        expected.customFields[0].label = 'Renamed';
      } else {
        assert.equal(ui.get('#patron-embed-allowed-origins').value, origins[0]);
        ui.edit('#patron-login-note', 'Unrelated');
      }
      available(ui.get('#settings-save')).click();
      await until(() => staffWrites(ui).length && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Save settled');
      const writes = staffWrites(ui).map(({ url, init }) => [init.method, url, init.body && JSON.parse(init.body)]);
      if (domain === 'origins') {
        assert.equal(writes.length, 1);
        const [[method, url, body]] = writes;
        assert.deepEqual([method, url, body.orgId, body.version, body.patron.loginNote, body.systemSettings.patronEmbedAllowedOrigins],
          ['POST', '/api/asap/staff/settings', 'system', 'settings-v2', 'Unrelated', origins]);
      } else {
        const requests = [['POST', '/api/asap/staff/settings', expected]];
        if (domain === 'formats') {
          requests.push(['DELETE', '/api/asap/staff/settings/formats/8?version=f8', undefined]);
          assert.match(ui.get('#settings-message').textContent, /Settings saved.*0 of 1/i);
          assert.equal(ui.get('#settings-form').inert, true);
        }
        assert.deepEqual(writes, requests);
      }
    });
  });
}

for (const scope of ['system', '2']) {
  test('Settings exploration closure staged configuration ' + scope, () =>
    fixture('?stage=settings&settingsScope=' + scope, async ui => {
      let rosters = 0, reads = 0, corrupt;
      const provider = { id: '3', version: 'p1', key: 'catalog', label: 'Catalog', isEnabled: true,
        urlTemplate: 'https://example.org/', overridden: scope === '2' };
      const format = { id: '7', code: 'book', version: 'f1', ownerOrganizationId: '1', label: 'Book',
        isEnabled: true, overridden: false, customFields: {} };
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return response(200, { users: [rosterAccount('v' + ++rosters)] });
        if (pathname.endsWith('/patron-codes')) return response(503, {});
        if (pathname.endsWith('/promotion-toms')) return response(200, { data: [null] });
        if (!pathname.endsWith('/settings')) return;
        reads++;
        const next = settingsSnapshot(scope);
        next.version = 'settings-v2';
        next.stored.configuredSystem.patron.loginNote = next.ui_text.loginNote = 'Server';
        next.stored.templates = next.stored.configuredSystem.templates = [{ ...rejectionTemplate }];
        next.stored.configuredSystem.providers = [{ ...provider, overridden: false }];
        next.stored.providers = [{ ...provider }];
        next.effective.externalSearchProviders = [{ ...provider }];
        next.stored.configuredSystem.formats = [{ ...format }];
        next.stored.formats = [{ ...format }];
        next.effective.formats = [{ ...format }];
        if (scope === '2') {
          Object.assign(next.stored.libraryOverride, { patron: null, workflow: null, email: null,
            providers: [{ kind: 'libraryOverride', id: '3', key: null, label: null, version: 'p2' }] });
          next.autoClaimStaff = [{ id: '30', label: 'Account 30' }];
          next.stored.autoClaimRules = [{ id: '1', materialFormatId: '7', active: false, staffUserId: null, version: 'r1' }];
        }
        corrupt?.(next);
        return response(200, { code: 'ok', data: next });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Initial roster');
      ui.get('.settings-staff-summary').click();
      ui.edit(staffName('30'), 'Staff draft');
      ui.get('#settings-nav-patron').click();
      ui.edit('#patron-login-note', 'Note draft');
      ui.allowDiscard();
      const refresh = async selector => {
        const before = reads;
        available(ui.get(selector)).click();
        await until(() => reads > before && !ui.get('#settings-form').inert, 'Configuration result');
        assert.equal(reads, before + 1);
      };
      for (corrupt of [
        data => { data.organization = settingsSnapshot('3').organization; },
        data => { data.effective.externalSearchProviders[0].label = 'Other catalog'; },
        data => { data.stored.providers[0].urlTemplate = 'https://other.example.org/'; },
        data => { data.stored.templates = [{ ...rejectionTemplate, displayName: 'Other rejection' }]; },
        data => { data.stored.publicationOptions = [{ organizationId: 1, id: 'past', label: 'Old', enabled: false }]; },
        data => { data.stored.allowedPatronCodeIds = [77]; },
        data => { data.effective.externalSearchProviders[0].key = 'other'; },
        data => { data.stored.configuredSystem.providers = []; },
        data => { data.stored.templates = [{ ...rejectionTemplate, id: '889' }]; },
        data => { data.effective.commonCreators = ['Missing creator']; },
        data => { data.effective.allowedPatronCodeIds = [77]; },
        data => { data.effective.publicationOptions = ['Missing option']; },
        data => { data.effective.formats[0].author = { mode: 'malformed', label: 'Author' }; },
        data => { data.effective.formats[0].messageBehavior = 'malformed'; },
        ...(scope === '2' ? [
          data => { data.effective.formats[0].customFields = { missing: { mode: 'optional' } }; },
          data => { data.stored.autoClaimRules[0].active = true; },
          data => { Object.assign(data.stored.autoClaimRules[0], { active: true, materialFormatId: '8', staffUserId: '30' }); }
        ] : []),
        data => {
          const providers = scope === 'system' ? data.stored.configuredSystem.providers : data.effective.externalSearchProviders;
          delete providers[0].key;
        },
        data => { delete data.effective.formats[0].version; },
        data => { data.stored.templates[0].subject = 123; },
        data => { data.stored.templates[0].sourceTemplateId = 'invalid'; },
        data => { data.customizations = { sectionsByLibrary: { 2: {} }, selectedGroups: [], selectedTemplateIds: [] }; },
        data => { delete data.stored.formatRules; },
        data => { data.stored.templates = [null]; },
        data => { data.stored.autoClaimRules = [{}]; },
        data => { delete data.stored.origins; },
        data => { data.effective.customFields = [{}]; },
        data => { data.staffTemplateDefinitions = [{ templateKey: 'staff_new_request', placeholders: [null] }]; },
        data => { delete data.version; }
      ]) {
        await refresh(reads % 2 ? '#settings-refresh' : '#settings-discard');
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        assert.equal(ui.get('#patron-login-note').value, 'Note draft');
        assert.equal(ui.get(staffName('30')).value, 'Staff draft');
        assert.equal(rosters, 1);
        assert.match(ui.get('#settings-message').textContent, /incomplete|malformed|invalid|inconsistent/i);
        assert.deepEqual(submittedChanges(ui), []);
      }
      corrupt = null;
      await refresh('#settings-discard');
      assert.equal(rosters, 2);
      assert.equal(ui.get('#settings-version').value, 'settings-v2');
      assert.equal(ui.get('#patron-login-note').value, 'Server');
      assert.equal(ui.get(staffName('30')).value, 'Account 30 v2');
      assert.deepEqual(submittedChanges(ui), []);
    }));
}

test('Settings exploration closure scope preparation validates before departure', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    ui.edit('#patron-login-note', 'Keep my original edit');
    ui.allowDiscard();
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/settings')) return;
      const next = settingsSnapshot('2');
      next.version = 'settings-v2';
      if (++reads === 1) delete next.stored.providers;
      if (reads === 2) {
        libraryDefinitions(next);
        next.stored.customFields.splice(1, 1);
      }
      return response(200, next);
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      selectSettingsScope(ui, '2');
      await until(() => reads === attempt && (ui.get('#settings-scope').value === 'system' || ui.params().get('settingsScope') === '2'), 'Scope result');
      assert.equal(ui.params().get('settingsScope'), 'system');
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.equal(ui.get('#patron-login-note').value, 'Keep my original edit');
    }
    selectSettingsScope(ui, '2');
    await until(() => ui.params().get('settingsScope') === '2', 'Fresh consent and complete scope');
    assert.equal(ui.get('#settings-version').value, 'settings-v2');
    assert.equal(ui.confirms.length, 3);
    assert.deepEqual(submittedChanges(ui), []);
  }));

for (const outcome of ['committed', 'uncertain', 'staff uncertain']) {
  test('Settings exploration closure configuration verification ' + outcome, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const staff = outcome === 'staff uncertain', committed = outcome === 'committed';
      const form = ui.get('#settings-form'), account = rosterAccount('v1');
      let reads = 0, rosters = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method !== 'GET') return committed
          ? response(200, { code: 'saved', data: { orgId: '2', version: 'settings-v2' } })
          : response(503, { message: 'Unavailable' });
        if (pathname.endsWith('/users')) return response(200, { users: [rosterAccount('v' + ++rosters)] });
        if (!pathname.endsWith('/settings')) return;
        const next = settingsSnapshot('2');
        next.version = 'settings-v2';
        next.stored.libraryOverride.patron.loginNote = 'Server';
        if (++reads === 1) delete next.stored.formatRules;
        if (reads === 2) next.stored.templates = [{ ...rejectionTemplate, subject: 123 }];
        if (reads === 3) {
          libraryDefinitions(next);
          next.stored.customFields.splice(1, 1);
        }
        if (reads === 4) libraryTemplates(next.stored, '902');
        if (reads === 6) next.organization = settingsSnapshot('3').organization;
        if (reads === 7) next.stored.systemSettings.libraryOrgIds = [3];
        if (reads === 5) {
          libraryDefinitions(next);
          libraryRules(next.stored, next.effective, 'lost');
        }
        return response(200, next);
      });
      if (staff) {
        ui.get('#settings-nav-staff').click();
        await until(() => ui.get(staffRow('30')), 'Initial roster');
        ui.get('.settings-staff-summary').click();
      }
      const field = staff ? staffName('30') : '#patron-login-note';
      ui.edit(field, 'My edit');
      available(staff ? staffRowButton('30', 'Save changes') : ui.get('#settings-save')).click();
      await until(() => submittedChanges(ui).length && !form.hasAttribute('aria-busy'), 'Mutation settled');
      const expected = [staff ? staffPut(account, 'My edit') : ['POST', '/api/asap/staff/settings',
        { orgId: '2', version: 'settings-v1', workflow: {}, patron: { loginNote: 'My edit' }, email: {} }]];
      assert.equal(reads, committed ? 1 : 0);
      ui.allowDiscard();
      for (let attempt = 1; attempt <= 8; attempt++) {
        if (!committed || attempt !== 1) available(ui.get('#settings-refresh')).click();
        await until(() => reads === attempt && !ui.get('#settings-refresh').disabled, 'Verification ' + attempt);
        assert.deepEqual(submittedChanges(ui), expected);
        if (attempt === 8) break;
        assert.equal(form.inert, true);
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        assert.equal(ui.get(field).value, 'My edit');
        assert.equal(ui.get('.settings-save-bar').hidden, false);
        assert.match(ui.get('#settings-save-title').textContent, committed ? /saved/i : /uncertain/i);
        assert.match(ui.get('#settings-save-detail').textContent, committed ? /save committed/i : /may have committed/i);
        assert.match(visibleStaffNotices(ui, '#settings-view'), /incomplete|malformed|inconsistent/i);
      }
      assert.equal(form.inert, false);
      assert.equal(ui.get('#settings-version').value, 'settings-v2');
      assert.equal(ui.get(field).value, staff ? 'Account 30 v2' : 'Server');
    }));
}

for (const cancel of [false, true]) {
  test('Settings exploration review Staff visit during configuration ' + (cancel ? 'cancellation' : 'acceptance'), () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const gate = Promise.withResolvers();
      let reads = 0, rosters = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/settings')) { reads++; return gate.promise; }
        if (pathname.endsWith('/users')) return response(200, { users: [rosterAccount('v' + ++rosters)] });
      });
      if (!cancel) {
        ui.get('#settings-nav-staff').click();
        await until(() => ui.get(staffRow('30')), 'Accepted roster');
        ui.get('#settings-nav-patron').click();
      }
      available(ui.get('#settings-refresh')).click();
      await until(() => reads, 'Pending configuration');
      available(ui.get('#settings-nav-staff')).click();
      assert.equal(rosters, cancel ? 0 : 1);
      if (cancel) available(ui.get('#settings-cancel-loading')).click();
      gate.resolve(response(200, { ...settingsSnapshot('system'), version: 'v2' }));
      const version = cancel ? 'v1' : 'v2';
      await until(() => ui.get(staffName('30'))?.value === 'Account 30 ' + version, 'Staff visit refresh');
      assert.equal(ui.get('#settings-version').value, cancel ? 'settings-v1' : 'v2');
      assert.equal(reads, 1);
      assert.equal(rosters, cancel ? 1 : 2);
      assert.deepEqual(submittedChanges(ui), []);
    }));
}

test('Settings exploration review roster permits local group reset', () =>
  fixture('?stage=settings&settingsScope=2', async ui => {
    const gate = Promise.withResolvers();
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/users')) return;
      return ++reads === 1 ? response(200, { users: [] }) : gate.promise;
    });
    ui.get('#settings-nav-staff').click();
    await until(() => reads && !ui.get('#staff-refresh').disabled, 'Initial roster');
    available(ui.get('#staff-refresh')).click();
    await until(() => reads === 2, 'Explicit refresh');
    ui.get('#settings-nav-patron').click();
    available(ui.get('#add-publication-option')).click();
    const row = '#publication-options-editor [data-option-id]';
    assert.ok(ui.get(row));
    ui.allowDiscard();
    available(ui.get('#publication-options-inherit-field .settings-use-system')).click();
    await until(() => !ui.get(row), 'Local reset during roster read');
    gate.resolve(response(200, { users: [] }));
    await until(() => !ui.get('#staff-refresh').disabled, 'Roster accepted');
    assert.equal(ui.confirms.length, 1);
    assert.equal(reads, 2);
    assert.deepEqual(submittedChanges(ui), []);
  }));

for (const [first, retry] of [['staff-refresh', 'staff-refresh'], ['settings-discard', 'staff-refresh'],
  ['settings-refresh', 'automatic'], ['settings-refresh', 'settings-refresh']]) {
  test('Settings exploration closure cancellation ' + first + ' then ' + retry, () =>
  fixture('?stage=settings&settingsScope=' + (retry === 'automatic' ? 'system' : '2'), async ui => {
    const gate = Promise.withResolvers(), latest = Promise.withResolvers();
    const draft = first === 'settings-discard';
    const notices = () => ui.get('#app-status').textContent + visibleStaffNotices(ui, '#settings-view');
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/users')) return;
      if (++reads === 2) return gate.promise;
      if (reads === 1) return response(200, { users: [rosterAccount('v1')] });
      if (draft && reads === 3) return response(503, { message: 'Roster unavailable' });
      if (draft && reads === 4) return response(200, { users: [{}] });
      return latest.promise;
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('30')), 'Initial roster');
    if (draft) {
      available(ui.get('#staff-add-toggle')).click();
      ui.edit('#staff-add-email', 'one@example.org');
      ui.allowDiscard();
    }
    available(ui.get('#' + first)).click();
    await until(() => reads === 2, 'Explicit refresh');
    available(ui.get('#settings-cancel-loading')).click();
    assert.match(ui.get('#app-status').textContent, /canceled/i);
    assert.match(ui.get('#settings-message').textContent, /canceled/i);
    if (draft) {
      for (const failure of [/Roster unavailable/, /incomplete/]) {
        available(ui.get('#staff-refresh')).click();
        await until(() => failure.test(notices()) && !ui.get('#staff-refresh').disabled, 'Retry failed');
        assert.equal(ui.get('#staff-add-email').value, 'one@example.org');
      }
    }
    if (retry === 'automatic') {
      ui.get('#settings-nav-patron').click();
      ui.get('#settings-nav-staff').click();
    } else available(ui.get('#' + retry)).click();
    await until(() => reads === (draft ? 5 : 3), 'Fresh roster request');
    const progress = notices();
    latest.resolve(response(200, { users: [rosterAccount('v3')] }));
    await until(() => ui.get(staffName('30')).value === 'Account 30 v3', 'Retry accepted');
    gate.resolve(response(200, { users: [rosterAccount('v2')] }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.get(staffName('30')).value, 'Account 30 v3');
    assert.equal(ui.get('#staff-add-email').value, '');
    assert.equal(reads, draft ? 5 : 3);
    assert.deepEqual(submittedChanges(ui), []);
    assert.doesNotMatch(notices(), /canceled|values were kept|Roster unavailable|incomplete/i);
    assert.doesNotMatch(progress, /canceled|values were kept/i);
  }));
}

for (const refusal of [null, 401, 403]) for (const action of ['Save changes', 'Add', 'Deactivate', 'Reactivate', 'Settings', 'actor change']) {
  if (refusal && action === 'actor change') continue;
  test((refusal ? 'Settings exploration closure write refusal ' + refusal + ' ' : 'Settings exploration boundary session before ') + action, () =>
    fixture('?stage=settings&settingsScope=' + (action === 'Settings' ? '2' : 'system'), async ui => {
      const user = { ...rosterAccount('v1'), active: action !== 'Reactivate' };
      ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(200, { users: [user] }) : undefined);
      const settings = action === 'Settings', add = action === 'Add', retire = action === 'actor change';
      ui.get(settings ? '#settings-nav-patron' : '#settings-nav-staff').click();
      if (!settings) {
        await until(() => ui.get(staffRow('30')), 'Initial account');
        if (!user.active) ui.get('#staff-show-inactive').click();
        ui.get(add ? '#staff-add-toggle' : '.settings-staff-summary').click();
      }
      const value = add ? 'next@example.org' : 'Draft';
      const field = settings ? '#patron-login-note' : add ? '#staff-add-email' : staffName('30');
      const edited = settings || add || retire || action === 'Save changes';
      if (edited) ui.edit(field, value);
      const trigger = settings ? ui.get('#settings-save') : add ? ui.get('#staff-add-submit') :
        staffRowButton('30', retire ? 'Save changes' : action);
      ui.allowDiscard();
      let checks = 0;
      const attempts = [];
      const expected = settings ? ['POST', '/api/asap/staff/settings', {
        orgId: '2', version: 'settings-v1', workflow: {}, patron: { loginNote: value }, email: {}
      }] : add ? ['POST', '/api/asap/staff/users', { email: value, role: 'staff', organizationId: 2 }]
        : edited ? staffPut(user, value) : [user.active ? 'DELETE' : 'POST',
          '/api/asap/staff/users/30' + (user.active ? '' : '/reactivate'), { version: 'v1' }];
      ui.setApi(({ pathname, init, staff }) => {
        if (pathname.endsWith('/session') && ++checks === 1 && !refusal) {
          return retire ? response(200, { authenticated: true, accessAllowed: true, staff: { ...staff, id: '21' } })
            : response(503, { message: 'Session check temporarily unavailable.' });
        }
        if (init.method !== 'GET') {
          attempts.push([init.method, pathname, JSON.parse(init.body)]);
          if (refusal === 401) return response(401, { code: 'staff_session_invalid' });
          if (refusal === 403) return response(403, { code: 'staff_scope_forbidden', accessAllowed: false });
          return response(400, { code: settings ? 'settings_invalid' : init.method === 'DELETE' ? 'invalid_version' : 'invalid_staff_user', message: 'Deliberate retry' });
        }
      });
      available(trigger).click();
      await until(() => ui.get('#workspace').hidden || /uncertain|temporarily unavailable/i.test(
        visibleStaffNotices(ui, '#settings-view') + ui.get('#settings-save-detail').textContent), 'Session result');
      assert.equal(checks, 1);
      if (refusal) {
        assert.deepEqual(attempts, [expected]);
        assert.equal(ui.get('#workspace').hidden, true);
        const message = ui.get('#signed-out-message').textContent;
        assert.doesNotMatch(message, /uncertain|may have committed|check saved values/i);
        assert.match(message, refusal === 401 ? /session ended/i : /access is not currently available/i);
        return;
      }
      assert.deepEqual(attempts, []);
      if (retire) {
        assert.equal(ui.get('#workspace').hidden, true);
        assert.doesNotMatch(ui.get('#signed-out-message').textContent, /uncertain|may have committed/i);
        return;
      }
      assert.doesNotMatch(visibleStaffNotices(ui, '#settings-view'), /outcome is uncertain|may have committed/i);
      assert.match(visibleStaffNotices(ui, '#settings-view'), /Session check temporarily unavailable/);
      if (edited) assert.equal(ui.get(field).value, value);
      available(trigger).click();
      await until(() => attempts.length && !ui.get('#settings-form').inert, 'Deliberate retry');
      assert.equal(checks, 2);
      assert.deepEqual(attempts, [expected]);
    }, { staff: { tenantId: 'preparation', authenticationEmail: 'admin@example.org' } }));
}

for (const staff of [false, true]) {
  test('Settings exploration outcome action rejection then unknown 403 ' + (staff ? 'account' : 'configuration'), () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const account = rosterAccount('v1');
      let writes = 0, reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method !== 'GET') return response(403, ++writes === 1
          ? { code: 'staff_scope_forbidden' } : staff ? { code: 'other' } : {});
        if (pathname.endsWith('/users')) return response(200, { users: [rosterAccount(reads ? 'v2' : 'v1')] });
        if (pathname.endsWith('/settings')) {
          reads++;
          return response(200, { ...settingsSnapshot('2'), version: 'settings-v2' });
        }
      });
      if (staff) {
        ui.get('#settings-nav-staff').click();
        await until(() => ui.get(staffRow('30')), 'Account loaded');
        ui.get('.settings-staff-summary').click();
      }
      const save = staff ? staffRowButton('30', 'Save changes') : ui.get('#settings-save');
      const field = staff ? staffName('30') : '#patron-login-note';
      const request = staff ? staffPut(account, 'Keep draft') : ['POST', '/api/asap/staff/settings',
        { orgId: '2', version: 'settings-v1', workflow: {}, patron: { loginNote: 'Keep draft' }, email: {} }];
      ui.edit(field, 'Keep draft');
      const form = ui.get('#settings-form');
      available(save).click();
      await until(() => writes === 1 && !form.hasAttribute('aria-busy'), 'Action rejected');
      assert.deepEqual(submittedChanges(ui), [request]);
      assert.equal(ui.get(field).value, 'Keep draft');
      available(save).click();
      await until(() => writes === 2 && !form.hasAttribute('aria-busy'), 'Unknown response');
      assert.equal(ui.get('#workspace').hidden, false);
      assert.equal(ui.get(field).value, 'Keep draft');
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.equal(actionable(save), false);
      assert.match(ui.get('#settings-save-title').textContent, /uncertain/i);
      save.click();
      assert.equal(reads, 0);
      ui.allowDiscard();
      available(ui.get('#settings-refresh')).click();
      await until(() => reads && !form.inert, 'Complete review');
      assert.equal(ui.get('#settings-version').value, 'settings-v2');
      assert.equal(reads, 1);
      assert.deepEqual(submittedChanges(ui), [request, request]);
    }, { staff: { tenantId: 'outcomes', authenticationEmail: 'admin@example.org' } }));
}

for (const staff of [false, true]) {
  test('Settings exploration outcome unknown client errors require review ' + (staff ? 'account' : 'configuration'), () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const account = rosterAccount('v1');
      let reply, reads = 0, rosters = 0;
      ui.setApi(({ pathname, init }) => {
        if (init.method !== 'GET') return reply;
        if (pathname.endsWith('/users')) { rosters++; return response(200, { users: [account] }); }
        if (pathname.endsWith('/settings')) return response(200, { ...settingsSnapshot('2'), version: 'settings-v' + ++reads });
      });
      if (staff) {
        ui.get('#settings-nav-staff').click();
        await until(() => ui.get(staffRow('30')), 'Roster ready');
      }
      const expected = [];
      const form = ui.get('#settings-form');
      ui.allowDiscard();
      for (const [status, code] of [[400, 'staff_session_changed'], [409], [422, 'staff_session_changed'],
        [429, 'temporary_error'], [400, staff ? 'staff_session_invalid' : 'invalid_staff_user'], [422, 'stale_version'], [405],
        [502], [502, 'temporary_error'], [502, 'patron_codes_unavailable']]) {
        if (staff && !actionable(ui.get(staffName('30')))) ui.get('.settings-staff-summary').click();
        const save = staff ? staffRowButton('30', 'Save changes') : ui.get('#settings-save');
        const field = staff ? staffName('30') : '#patron-login-note';
        const version = ui.get('#settings-version').value;
        const before = [reads, rosters];
        reply = response(status, code ? { code } : {});
        ui.edit(field, 'Keep draft');
        expected.push(staff ? staffPut(account, 'Keep draft') : ['POST', '/api/asap/staff/settings',
          { orgId: '2', version, workflow: {}, patron: { loginNote: 'Keep draft' }, email: {} }]);
        available(save).click();
        await until(() => staffWrites(ui).length === expected.length && !form.hasAttribute('aria-busy'), 'Write settled');
        save.click();
        await settle();
        assert.deepEqual(submittedChanges(ui), expected, 'No retry on ' + status);
        assert.deepEqual([reads, rosters], before);
        assert.equal(ui.get(field).value, 'Keep draft');
        assert.equal(ui.get('#settings-version').value, version);
        assert.match(ui.get('#settings-save-title').textContent, /uncertain/i);
        assert.equal(actionable(save), false);
        available(ui.get('#settings-refresh')).click();
        await until(() => reads > before[0] && !form.inert, 'Explicit review');
        assert.deepEqual(submittedChanges(ui), expected);
      }
    }, { staff: { tenantId: 'matrix', authenticationEmail: 'admin@example.org' } }));
}

for (const result of ['wire identity code', 'refused', 'late rejection', 'late forbidden', 'late success', 'late unavailable',
  'late unknown conflict', 'late unknown validation']) {
  test('Settings exploration outcome earlier library receipt and ' + result, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const readiness = Promise.withResolvers(), pending = Promise.withResolvers();
      const independent = result.startsWith('late');
      let writes = 0, reads = 0, checking = false;
      ui.setApi(({ pathname, parsed, init }) => {
        if (independent && pathname.endsWith('/email-readiness') && parsed.searchParams.get('organizationId') === '3') {
          checking = true;
          return readiness.promise;
        }
        if (!pathname.endsWith('/settings')) return;
        if (init.method === 'POST') return ++writes === 1
          ? response(200, { code: 'saved', data: { orgId: '2', version: 'settings-v2' } }) : pending.promise;
        return ++reads === 1 ? response(503, {}) : response(200, { ...settingsSnapshot('3'), version: 'settings-v3' });
      });
      const save = note => {
        ui.edit('#patron-login-note', note);
        available(ui.get('#settings-save')).click();
      };
      const message = () => ui.get('#signed-out-message').textContent;
      save('First intent');
      await until(() => reads && !ui.get('#settings-form').hasAttribute('aria-busy'), 'Failed verification');
      assert.equal(ui.get('#settings-form').inert, true);
      ui.allowDiscard();
      selectSettingsScope(ui, '3');
      await until(() => ui.get('#settings-version').value === 'settings-v3' && (!independent || checking), 'Other scope');
      save('Second intent');
      await until(() => writes === 2, 'Second dispatch');
      if (independent) readiness.resolve(response(401, { code: 'staff_session_invalid' }));
      else pending.resolve(result === 'refused' ? response(403, { code: 'staff_scope_forbidden', accessAllowed: false })
        : response(401, { code: 'staff_session_changed' }));
      await until(() => ui.get('#workspace').hidden || !ui.get('#settings-form').hasAttribute('aria-busy'), 'Retirement');
      assert.equal(ui.get('#signed-out').hidden, false);
      assert.equal(ui.get('#signed-out-message').getAttribute('role'), 'status');
      assert.match(message(), result === 'refused' ? /access is not currently available/i : /outcome is uncertain/i);
      assert.match(message(), /library 2.*Settings saved/i);
      if (independent) {
        const before = message();
        pending.resolve(result === 'late success' ? response(200, { code: 'saved', data: { orgId: '3', version: 'v4' } })
          : result === 'late forbidden' ? response(403, { code: 'staff_scope_forbidden' })
          : result === 'late rejection' ? response(409, { code: 'stale_version' })
          : result === 'late unknown conflict' ? response(409, {})
          : result === 'late unknown validation' ? response(422, { code: 'staff_session_changed' })
          : response(503, {}));
        await until(() => message() !== before, 'Current attempt settled');
      }
      const current = message().split(/library 2/i)[0];
      if (result === 'late success') assert.match(current, /library 3.*Settings saved/i);
      else if (['late rejection', 'late forbidden', 'refused'].includes(result)) assert.match(current, /library 3.*rejected/i);
      else assert.match(current, /library 3.*uncertain/i);
      if (['late rejection', 'late forbidden', 'late success', 'refused'].includes(result)) assert.doesNotMatch(message(), /uncertain/i);
      assert.match(message(), /library 2.*Settings saved/i);
      assert.equal(reads, 2);
      assert.deepEqual(submittedChanges(ui), [
        ['POST', '/api/asap/staff/settings', { orgId: '2', version: 'settings-v1', workflow: {}, patron: { loginNote: 'First intent' }, email: {} }],
        ['POST', '/api/asap/staff/settings', { orgId: '3', version: 'settings-v3', workflow: {}, patron: { loginNote: 'Second intent' }, email: {} }]
      ]);
    }, { staff: { tenantId: 'receipts', authenticationEmail: 'admin@example.org' } }));
}

for (const result of ['unsent', 'rejected', 'unknown', 'malformed', 'late success', 'late unknown', 'late refusal']) {
  test('Settings exploration chained deletion ' + result, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const data = settingsSnapshot('2');
      data.version = 'settings-v2';
      libraryDefinitions(data);
      for (const [id, code, version] of [['9007199254740993', 'large', 'f+/='], ['10', 'last', 'f10']]) {
        const format = { ...data.stored.formats[1], id, code, label: code, version };
        data.stored.formats.push(format);
        data.stored.libraryOverride.formats.push({ ...format, kind: 'custom' });
        data.effective.formats.push({ ...format });
      }
      const pending = Promise.withResolvers(), readiness = Promise.withResolvers();
      const late = result.startsWith('late');
      const confirmed = late || result === 'unknown' ? 1 : 0;
      const reads = [];
      let writes = 0, checking = false;
      ui.setApi(({ pathname, init, parsed }) => {
        if (late && pathname.endsWith('/email-readiness')) { checking = true; return readiness.promise; }
        if (pathname.endsWith('/session') && result === 'unsent' && writes === 1) return response(503, {});
        if (init.method === 'DELETE') {
          writes++;
          if (confirmed && writes === 2) return response(200, { code: 'format_deleted', data: { formatId: '8' } });
          return pending.promise;
        }
        if (!pathname.endsWith('/settings')) return;
        if (init.method === 'POST') {
          writes++;
          return response(200, { code: 'saved', data: { orgId: '2', version: 'v3' } });
        }
        reads.push(parsed.searchParams.get('orgId'));
        if (reads.length === 1) return response(200, data);
        if (reads.length === 2) return response(503, { message: 'Reload unavailable' });
        const next = { ...settingsSnapshot('2'), version: 'v4' };
        if (reads.length === 3) delete next.stored.formatRules;
        return response(200, next);
      });
      const form = ui.get('#settings-form'), save = ui.get('#settings-save');
      const refresh = () => available(ui.get('#settings-refresh')).click();
      const requests = () => staffWrites(ui).map(({ url, init }) => [init.method, url, init.body && JSON.parse(init.body)]);
      const expected = [
        ['POST', '/api/asap/staff/settings', { orgId: '2', version: 'settings-v2', workflow: {}, email: {}, patron: {},
          formats: [{ id: '7', code: 'good', version: 'f7', ownerOrganizationId: 2 }] }],
        ['DELETE', '/api/asap/staff/settings/formats/8?version=f8', undefined],
        ['DELETE', '/api/asap/staff/settings/formats/9007199254740993?version=f%2B%2F%3D', undefined]
      ].slice(0, result === 'unsent' ? 1 : 2 + confirmed);
      refresh();
      await until(() => ui.get('[data-format-code="last"]') && (!late || checking), 'Formats ready');
      for (const code of ['lost', 'large', 'last']) available(ui.get(`[data-format-code="${code}"] [data-row-action="delete"]`)).click();
      available(save).click();
      await until(() => writes === expected.length, 'Expected dispatches');
      assert.deepEqual(requests(), expected);
      if (late) {
        readiness.resolve(response(401, { code: 'staff_session_invalid' }));
        await until(() => ui.get('#workspace').hidden, 'Independent retirement');
        const message = () => ui.get('#signed-out-message').textContent;
        assert.match(message(), /Settings saved.*1 of 3.*uncertain/i);
        pending.resolve(result === 'late success' ? response(200, { code: 'format_deleted', data: { formatId: '9007199254740993' } })
          : result === 'late refusal' ? response(409, { code: 'format_referenced' }) : response(409, {}));
        await settle();
        assert.match(message(), result === 'late success' ? /Settings saved.*2 of 3/i
          : result === 'late refusal' ? /Settings saved.*1 of 3.*rejected/i : /Settings saved.*1 of 3.*uncertain/i);
        assert.deepEqual(requests(), expected);
        return;
      }
      pending.resolve(result === 'rejected' ? response(409, { code: 'format_referenced' })
        : result === 'malformed' ? response(200, { code: 'format_deleted', data: { formatId: '7' } }) : response(403, {}));
      await until(() => !form.hasAttribute('aria-busy'), 'Chain settled');
      const message = () => ui.get('#settings-message').textContent;
      assert.match(message(), new RegExp('Settings saved.*' + confirmed + ' of 3'));
      assert.equal(form.inert, true);
      assert.deepEqual(requests(), expected);
      if (result === 'unsent' || result === 'rejected') {
        assert.doesNotMatch(message(), /uncertain/i);
        assert.match(message(), result === 'unsent' ? /not sent/i : /rejected/i);
        ui.get('[data-view="queue"]').click();
        await until(() => ui.get('#settings-view').hidden, 'Confirmed Save can depart');
        return;
      }
      assert.match(message(), /deletion.*uncertain/i);
      for (const attempt of [2, 3]) {
        refresh();
        await until(() => reads.length === attempt && !ui.get('#settings-refresh').disabled, 'Failed review');
        const failure = message();
        if (confirmed) {
          selectSettingsScope(ui, '3');
          await settle();
          assert.equal(ui.get('#settings-scope').value, '2');
          assert.equal(reads.length, attempt, 'Scope change must not start a replacement read');
        }
        assert.match(failure, new RegExp('Settings saved.*' + confirmed + ' of 3.*uncertain', 'i'));
        assert.equal(form.inert, true);
        assert.equal(ui.get('#settings-version').value, 'settings-v2');
        assert.equal(actionable(save), false);
        assert.equal(protectedUnload(ui), true);
        save.click();
        ui.get('[data-view="queue"]').click();
        ui.get('#sign-out').click();
        await settle();
        assert.equal(ui.get('#settings-scope').value, '2');
        assert.equal(ui.get('#settings-view').hidden, false);
        assert.equal(reads.length, attempt);
        assert.deepEqual(requests(), expected);
      }
      refresh();
      await until(() => ui.get('#settings-version').value === 'v4' && !form.inert, 'Explicit recovery');
      assert.deepEqual(reads, ['2', '2', '2', '2']);
      assert.deepEqual(requests(), expected);
      assert.equal(protectedUnload(ui), false);
      ui.get('[data-view="queue"]').click();
      await until(() => ui.get('#settings-view').hidden, 'Reviewed deletion can depart');
    }, { staff: { tenantId: 'chain', authenticationEmail: 'admin@example.org' } }));
}

test('Settings exploration outcome interrupted format deletion retains the Save receipt', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    const data = settingsSnapshot('2');
    libraryDefinitions(data);
    ui.setApi(({ init, pathname }) => {
      if (init.method === 'DELETE') return response(401, {});
      if (pathname.endsWith('/settings')) return init.method === 'POST'
        ? response(200, { code: 'saved', data: { orgId: '2', version: 'v2' } }) : response(200, data);
    });
    available(ui.get('#settings-refresh')).click();
    await until(() => ui.get('[data-format-code="lost"]'), 'Formats loaded');
    available(ui.get('[data-format-code="lost"] [data-row-action="delete"]')).click();
    available(ui.get('#settings-save')).click();
    await until(() => ui.get('#workspace').hidden, 'Access lost during deletion');
    assert.deepEqual(staffWrites(ui).map(({ url, init }) => [init.method, url, init.body && JSON.parse(init.body)]), [
      ['POST', '/api/asap/staff/settings', { orgId: '2', version: 'settings-v1', workflow: {}, email: {}, patron: {},
        formats: [{ id: '7', code: 'good', version: 'f7', ownerOrganizationId: 2 }] }],
      ['DELETE', '/api/asap/staff/settings/formats/8?version=f8', undefined]
    ]);
    assert.match(ui.get('#signed-out-message').textContent, /Settings saved.*0 of 1.*deletion.*uncertain/i);
  }, { staff: { tenantId: 'chain', authenticationEmail: 'admin@example.org' } }));

for (const result of ['unrecognized 401', 'rejected', 'committed']) {
  test('Settings exploration closure access loss after ' + result, () =>
    fixture('?stage=settings&settingsScope=2', async ui => {
      const user = rosterAccount('v1');
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users')) return ++reads === 1 ? response(200, { users: [user] })
          : response(401, { code: 'staff_session_invalid' });
        if (init.method !== 'PUT') return;
        if (result === 'unrecognized 401') return response(401, {});
        if (result === 'rejected') return response(409, { code: 'stale_version' });
        return response(200, { user: { ...user, version: 'v2', displayName: 'My edit' },
          cleanup: { rulesDeactivated: 2, openTitleClaimsCleared: 3, openAdditionalCopyClaimsCleared: 4 } });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Initial roster');
      ui.get('.settings-staff-summary').click();
      ui.edit(staffName('30'), 'My edit');
      available(staffRowButton('30', 'Save changes')).click();
      await until(() => ui.get('#workspace').hidden, 'Access retired');
      assert.deepEqual(submittedChanges(ui), [staffPut(user, 'My edit')]);
      assert.equal(reads, result === 'unrecognized 401' ? 1 : 2);
      const message = ui.get('#signed-out-message').textContent;
      if (result === 'unrecognized 401') return assert.match(message, /outcome is uncertain/i);
      assert.doesNotMatch(message, /uncertain|may have committed/i);
      assert.match(message, result === 'committed' ? /Staff changes saved.*2.*3.*4/ : /session ended/i);
    }, { staff: { tenantId: 'retirement', authenticationEmail: 'admin@example.org' } }));
}

for (const [active, change] of [[true, 'version'], [false, 'version'], [true, 'active'], [false, 'active'],
  [true, 'missing'], [false, 'role'], [true, 'organization'], [true, 'unchanged'], [false, 'cancel']]) {
  test('Settings exploration decision ' + (active ? 'Deactivate ' : 'Reactivate ') + change, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const gate = Promise.withResolvers(), original = { ...rosterAccount('v1'), active };
      const current = { ...original, ...{
        version: { version: 'v2' }, active: { active: !active, version: 'v2' },
        role: { role: 'admin' }, organization: { organizationId: 3 }
      }[change] };
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return ++reads === 1 ? response(200, { users: [original] }) : gate.promise;
        if (pathname.includes('/users/')) return response(400, { code: 'invalid_version' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Initial account');
      available(ui.get('#staff-show-inactive')).click();
      available(ui.get('.settings-staff-summary')).click();
      ui.get('#settings-nav-patron').click();
      ui.get('#settings-nav-staff').click();
      await until(() => reads === 2, 'Automatic roster pending');
      require('./helpers/confirmation.cjs').answerConfirmations(window, () => null);
      const open = enabled => available(staffRowButton('30', enabled ? 'Deactivate' : 'Reactivate')).click();
      open(active);
      await until(() => ui.get('#confirmation-dialog')?.open, 'Decision open');
      const decision = ui.get('#confirmation-dialog .form-actions button:' + (change === 'cancel' ? 'first' : 'last') + '-child');
      gate.resolve(response(200, { users: change === 'missing' ? [] : [current] }));
      await until(() => !ui.get('#staff-refresh').disabled, 'Authoritative roster accepted');
      decision.click();
      await settle();
      if (change !== 'unchanged') {
        assert.deepEqual(submittedChanges(ui), [], 'Obsolete or canceled approval must send nothing');
        if (change === 'cancel') return;
        assert.match(ui.get('#staff-access-status').textContent, /changed|no longer/i);
        if (change === 'missing') return;
        open(current.active);
        await until(() => ui.get('#confirmation-dialog')?.open, 'Fresh decision');
        ui.get('#confirmation-dialog .form-actions button:last-child').click();
      }
      await until(() => staffWrites(ui).length && !ui.get('#settings-form').inert, 'Current request');
      assert.deepEqual(submittedChanges(ui), [[current.active ? 'DELETE' : 'POST',
        '/api/asap/staff/users/30' + (current.active ? '' : '/reactivate'), { version: current.version }]]);
    }));
}

test('Settings exploration competing Add and existing staff editors require a choice before either can submit', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    const account = rosterAccount('v1');
    ui.setApi(({ pathname, init }) => {
      if (init.method === 'PUT') return response(400, { code: 'invalid_staff_user' });
      if (pathname.endsWith('/users')) return response(200, { users: [account] });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('30')), 'Initial account');
    available(ui.get('.settings-staff-summary')).click();
    ui.edit(staffName('30'), 'Keep this edit');
    const save = staffRowButton('30', 'Save changes'), detail = ui.get('#settings-save-detail');
    assert.match(detail.textContent, /save changes/i);
    available(ui.get('#staff-add-toggle')).click();
    ui.edit('#staff-add-email', 'new@example.org');
    const add = ui.get('#staff-add-submit');
    const assertChoice = control => {
      assert.match(control.textContent, /cancel/i);
      assert.doesNotMatch(control.textContent, /\bsave\b|use add staff/i);
    };
    assertChoice(detail);
    for (const action of [add, save]) {
      available(action).click();
      await settle();
      assertChoice(ui.get('#settings-message'));
      assert.deepEqual(submittedChanges(ui), []);
    }
    available(ui.get('#staff-add-cancel')).click();
    assert.match(detail.textContent, /save changes/i);
    ui.get('#settings-nav-patron').click();
    const original = ui.get('#patron-login-note').value;
    ui.edit('#patron-login-note', 'Competing settings');
    assertChoice(detail);
    available(ui.get('#settings-save')).click();
    await settle();
    assertChoice(ui.get('#settings-message'));
    ui.get('#settings-nav-staff').click();
    available(save).click();
    await settle();
    assertChoice(ui.get('#settings-message'));
    assert.deepEqual(submittedChanges(ui), []);
    ui.get('#settings-nav-patron').click();
    ui.edit('#patron-login-note', original);
    ui.get('#settings-nav-staff').click();
    assert.match(detail.textContent, /save changes/i);
    available(save).click();
    await until(() => staffWrites(ui).length && !ui.get('#settings-form').inert, 'Admitted after Cancel');
    assert.deepEqual(submittedChanges(ui), [staffPut(account, 'Keep this edit')]);
  }));

for (const { action, method, suffix, active } of lifecycle.removedCases()) {
  test('Settings exploration ownership removed after rejected ' + action, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const account = { ...rosterAccount('v1'), active, notificationEmail: null };
      const reconciliation = Promise.withResolvers();
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return ++reads === 2 ? reconciliation.promise : response(200, { users: [account] });
        if (pathname.includes('/users/')) return response(409, { code: 'stale_version' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Initial account');
      if (!account.active) available(ui.get('#staff-show-inactive')).click();
      available(ui.get('.settings-staff-summary')).click();
      ui.allowDiscard();
      available(staffRowButton('30', action)).click();
      await until(() => reads === 2, 'Conflict reconciliation');
      if (!active) available(ui.get('#settings-nav-patron')).click();
      reconciliation.resolve(response(200, { users: [] }));
      await until(() => !ui.get('#settings-form').inert, 'Rejected operation settled');
      assert.equal(ui.get(staffRow('30')), null);
      const expected = method === 'PUT' ? staffPut(account, account.displayName)
        : [method, '/api/asap/staff/users/30' + suffix, { version: 'v1' }];
      assert.deepEqual(submittedChanges(ui), [expected]);
      const status = ui.get((active ? '#staff-access-status' : '#settings-message') + '[role="status"][aria-live="polite"]');
      assert.equal(status.closest('[hidden], [inert]'), null);
      assert.match(status.textContent, /30@example\.org.*failed.*409.*no longer.*roster/i);
      assert.doesNotMatch(status.textContent, /draft|deactivated|reactivated|saved/i);
      available(ui.get(active ? '#staff-refresh' : '#settings-nav-staff')).click();
      await until(() => reads === 3 && !ui.get('#staff-refresh').disabled, 'Current account returns');
      assert.equal(status.textContent, '', 'A fresh action replaces the transient result');
      assert.deepEqual(submittedChanges(ui), [expected]);
    }));
}

for (const active of [true, false]) for (const absent of [false, true]) {
  const action = active ? 'Deactivate' : 'Reactivate';
  test('Settings exploration ownership ' + action + (absent ? ' absent' : ' changed'), () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const account = { ...rosterAccount('v1'), active }, current = { ...rosterAccount('v2'), active };
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users')) return response(200, { users: ++reads === 1 ? [account] : absent ? [] : [current] });
        if (pathname.includes('/users/')) return init.method === 'PUT' ? response(409, { code: 'stale_version' }) : response(400, { code: 'invalid_version' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('30')), 'Account ready');
      if (!active) available(ui.get('#staff-show-inactive')).click();
      available(ui.get('.settings-staff-summary')).click();
      ui.allowDiscard();
      ui.edit(staffName('30'), 'Retained');
      available(staffRowButton('30', 'Save changes')).click();
      await until(() => reads === 2 && !ui.get('#settings-form').inert, 'Reconciled');
      assert.equal(ui.get(staffName('30')).value, 'Retained');
      assert.match(ui.get(staffRow('30')).textContent, absent ? /no longer.*roster/i : /changed elsewhere/i);
      assert.equal(actionable(staffRowButton('30', 'Save changes')), false);
      assert.equal(actionable(staffRowButton('30', 'Cancel')), true);
      const detail = ui.get('#settings-save-detail');
      const recovery = absent ? /unavailable|no longer/i : /changed|conflict/i;
      assert.match(detail.textContent, recovery);
      assert.match(detail.textContent, /Cancel/i);
      assert.doesNotMatch(detail.textContent, /\bsave\b/i);
      ui.get('#settings-nav-patron').click();
      available(ui.get('#clear-branding-logo')).click();
      await until(() => ui.get('#settings-draft-blockers button'), 'Conflict blocks Clear');
      assert.match(ui.get('#settings-message').textContent, recovery);
      assert.doesNotMatch(ui.get('#settings-message').textContent, /\bsave\b/i);
      available(ui.get('#settings-draft-blockers button')).click();
      ui.edit(staffName('30'), account.displayName);
      assert.doesNotMatch(detail.textContent, /\bsave\b/i);
      assert.equal(actionable(staffRowButton('30', 'Save changes')), false);
      const lifecycleAction = staffRowButton('30', action);
      lifecycleAction.click();
      await settle();
      assert.deepEqual(submittedChanges(ui), [staffPut(account, 'Retained')], 'Manual reversion cannot authorize a stale lifecycle request');
      assert.equal(actionable(lifecycleAction), false);
      available(staffRowButton('30', 'Cancel')).click();
      assert.doesNotMatch(ui.get('#staff-access-status').textContent, /409|refreshed roster/i);
      if (absent) return assert.equal(ui.get(staffRow('30')), null);
      assert.equal(ui.get(staffName('30')).value, current.displayName);
      available(lifecycleAction).click();
      await until(() => staffWrites(ui).length === 2 && !ui.get('#settings-form').inert, 'Recovered lifecycle request');
      assert.deepEqual(submittedChanges(ui), [staffPut(account, 'Retained'),
        [active ? 'DELETE' : 'POST', '/api/asap/staff/users/30' + (active ? '' : '/reactivate'), { version: 'v2' }]]);
    }));
}

for (const { action, boundary, result, obsolete, peer, unresolved } of lifecycle.conflictCases()) {
  test(['Settings exploration ownership verification', action, boundary, result, peer ? 'peer' : 'draft'].join(' '), () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const original = Promise.withResolvers(), replacement = Promise.withResolvers();
      const account = rosterAccount('v1'), sync = { ...rosterAccount('p1', '31'), notificationEmail: null };
      const list = users => response(200, { users });
      let reads = 0, signal;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings')) return response(200, { ...settingsSnapshot('system'), version: 'settings-v2' });
        if (pathname.endsWith('/users/30') || pathname.endsWith('/users/31')) return response(409, { code: 'stale_version' });
        if (!pathname.endsWith('/users')) return;
        if (++reads === 1) return list([account, sync]);
        if (reads === 2) { signal = init.signal; return original.promise; }
        return reads === 3 ? replacement.promise : list([rosterAccount('v3'), sync]);
      });
      const click = selector => available(ui.get(selector)).click();
      const status = ui.get('#settings-roster-status'), form = ui.get('#settings-form');
      click('#settings-nav-staff');
      await until(() => ui.get(staffRow('31')), 'Initial roster');
      for (const id of ['30', '31']) click(staffRow(id) + ' .settings-staff-summary');
      ui.edit(staffName('30'), 'Retained');
      ui.allowDiscard();
      click(action === 'reload' ? '#settings-refresh' : '#settings-discard');
      await until(() => reads === 2, 'Global roster pending');
      const attempted = staffRowButton(peer ? '31' : '30', 'Save changes');
      assert.equal(actionable(attempted), false);
      attempted.click();
      assert.deepEqual(submittedChanges(ui), []);
      if (boundary === 'failed') {
        original.resolve(response(503, { message: 'Original unavailable' }));
        await until(() => !ui.get('#staff-refresh').disabled, 'Failed read');
        assert.match(status.textContent, /refresh roster/i);
      } else click('#settings-cancel-loading');
      available(staffRowButton(peer ? '31' : '30', 'Save changes')).click();
      await until(() => reads === 3, 'Replacement verification');
      if (obsolete) assert.ok(signal.aborted);
      const finishOld = async () => { original.resolve(list([rosterAccount('obsolete')])); await settle(); };
      if (obsolete === 'before') await finishOld();
      if (!peer) click('#settings-nav-patron');
      replacement.resolve(result === 'fail' ? response(503, { message: 'Replacement unavailable' })
        : result === 'incomplete' ? list([{}]) : list([account, sync]));
      await until(() => !form.inert && !ui.get('#staff-refresh').disabled, 'Definitive rejection unlocks editing');
      if (obsolete === 'after') await finishOld();
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.doesNotMatch(ui.get('#settings-save-detail').textContent, /organization list is unavailable/i);
      assert.equal(ui.get(staffName('30')).value, 'Retained');
      assert.equal(ui.get('#settings-staff').hidden, !peer);
      assert.match(ui.get('#staff-access-status').textContent, /failed.*409/i);
      if (unresolved) {
        assert.match(visibleStaffNotices(ui, '#settings-view'), /roster.*staff drafts.*refresh roster.*staff access/i);
        assert.match(ui.get('#staff-access-status').textContent, result === 'fail' ? /Replacement unavailable/ : /incomplete/);
      } else assert.equal(status.textContent, '');
      if (!peer) click('#settings-nav-staff');
      available(staffRowButton('30', 'Save changes'));
      click('#staff-refresh');
      await until(() => reads === 4 && !ui.get('#staff-refresh').disabled, 'Explicit current recovery');
      assert.equal(status.textContent, '');
      assert.equal(ui.get('#staff-access-status').textContent, '');
      assert.deepEqual(submittedChanges(ui), [peer ? staffPut(sync, sync.displayName) : staffPut(account, 'Retained')]);
    }));
}

function assertReadAdmission(ui, global, trigger) {
  const form = ui.get('#settings-form');
  assert.equal(Boolean(form.inert), global);
  assert.equal(actionable(ui.get(staffName('30'))), false);
  const confirmations = ui.confirms.length;
  for (const control of [ui.get('#settings-refresh'), ui.get('#settings-discard'), ui.get('#staff-refresh'),
    ui.get('#staff-add-cancel'), ui.get('#staff-add-submit'), staffRowButton('30', 'Save changes'),
    staffRowButton('30', 'Cancel'), staffRowButton('30', 'Deactivate')]) {
    assert.equal(actionable(control), false, control.textContent);
    // Queued events can reach handlers even when the native control is disabled.
    control.dispatchEvent(new ui.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  }
  if (global) form.dispatchEvent(new ui.dom.window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(ui.confirms.length, confirmations);
  assert.ok(!ui.get('#confirmation-dialog')?.open);
  assert.deepEqual(submittedChanges(ui), []);
  assert.equal(ui.get(staffName('30')).value, 'Draft');
  assert.equal(ui.get('#settings-version').value, 'settings-v1');
  assert.equal(ui.get('#patron-login-note').value, 'Patron edit');
  assert.ok(protectedUnload(ui));
  assert.ok(document.activeElement === available(ui.get('#settings-cancel-loading')), trigger.id);
}

for (const [index, sequence] of lifecycle.readCases(lifecycleSeed).entries()) {
  const { action, result, category, scope = 'system', moveFocus } = sequence;
  test(['Settings exploration', lifecycleSeed, index, action, result, category, scope].join(' '), () =>
    fixture('?stage=settings&settingsScope=' + scope + '#settings-patron', async ui => {
      const expected = lifecycle.readModel(sequence);
      const configuration = Promise.withResolvers(), catalog = Promise.withResolvers(), roster = Promise.withResolvers();
      const list = version => response(200, { users: [rosterAccount(version), rosterAccount(version, '31')] });
      let reads = 0, loads = 0, catalogs = 0, signal;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users/30')) return response(400, { code: 'invalid_staff_user', message: 'Explicit Save' });
        if (pathname.endsWith('/users') && ++reads === 1) return list('v1');
        signal = init.signal;
        if (pathname.endsWith('/users')) return roster.promise;
        if (pathname.endsWith('/settings')) { loads++; return configuration.promise; }
        if (pathname.endsWith('/organizations')) { catalogs++; return catalog.promise; }
      });
      const click = selector => available(ui.get(selector)).click();
      const note = '#patron-login-note';
      ui.edit(note, 'Patron edit');
      click('#settings-nav-staff');
      await until(() => ui.get(staffRow('31')), 'Initial roster');
      for (const id of ['30', '31']) click(staffRow(id) + ' .settings-staff-summary');
      ui.edit(staffName('30'), 'Draft');
      ui.edit(staffName('31'), 'Peer');
      click('#staff-add-toggle');
      ui.edit('#staff-add-email', 'add@example.org');
      if (category === 'patron') click('#settings-nav-patron');
      ui.allowDiscard();
      const trigger = available(ui.get({ discard: '#settings-discard', reload: '#settings-refresh', refresh: '#staff-refresh' }[action]));
      trigger.focus();
      trigger.click();
      const latest = settingsSnapshot(scope);
      latest.version = 'settings-v2';
      (latest.stored.libraryOverride || latest.stored.configuredSystem).patron.loginNote = latest.ui_text.loginNote = 'Fresh note';
      const cancel = () => {
        click('#settings-cancel-loading');
        assert.ok(signal.aborted);
        assert.ok(actionable(trigger));
      };
      if (expected.global) {
        await until(() => loads && catalogs, 'Configuration pending');
        assertReadAdmission(ui, true, trigger);
        if (result === 'cancel configuration') cancel();
        configuration.resolve(result === 'configuration' ? response(503, { message: 'Configuration unavailable' }) : response(200, latest));
        if (result === 'cancel catalog') {
          await new Promise(resolve => setImmediate(resolve));
          assertReadAdmission(ui, true, trigger);
          cancel();
        }
        catalog.resolve(response(200, { data: result === 'catalog' ? [] : defaultOrganizations }));
      }
      if (expected.roster) {
        await until(() => reads === 2, 'Roster pending');
        assertReadAdmission(ui, expected.global, trigger);
        if (moveFocus) available(ui.get('#settings-nav-' + category)).focus();
        if (result === 'cancel') cancel();
        roster.resolve(result === 'fail' ? response(503, { message: 'Roster unavailable' })
          : result === 'incomplete' ? response(200, { users: [{}] }) : list('v2'));
      }
      await until(() => !ui.get('#staff-refresh').disabled && !ui.get('#settings-refresh').disabled, 'Read settled');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(reads, expected.roster ? 2 : 1);
      assert.equal(loads, Number(expected.global));
      assert.equal(catalogs, loads);
      assert.equal(ui.confirms.length, 1);
      assert.equal(ui.get('#settings-version').value, expected.version);
      assert.equal(ui.get(note).value, expected.note);
      assert.equal(ui.get(staffName('30')).value, expected.name);
      assert.equal(ui.get(staffName('31')).value, expected.accepted ? 'Account 31 v2' : 'Peer');
      assert.equal(ui.get('#staff-add-email').value, expected.accepted ? '' : 'add@example.org');
      assert.equal(protectedUnload(ui), !expected.accepted || !expected.global);
      assert.equal(ui.get('#settings-cancel-loading').hidden, true);
      assert.deepEqual(submittedChanges(ui), []);
      const target = moveFocus ? ui.get('#settings-nav-' + category) : trigger.hidden ? ui.get('#settings-refresh') : trigger;
      assert.ok(document.activeElement === available(target), 'Surviving focus ' + target.id);
      const notices = visibleStaffNotices(ui, '#settings-view');
      if (!expected.accepted) {
        assert.doesNotMatch(notices, /settings (?:changes discarded|reloaded)/i);
        const reason = { configuration: /Configuration unavailable/, catalog: /organization/i,
          fail: /Roster unavailable/i, incomplete: /incomplete/i }[result] || /cancel/i;
        assert.match(notices, reason);
        if (category === 'patron') {
          assert.match(ui.get('#settings-roster-status').textContent, /staff drafts.*refresh roster/i);
          click('#settings-nav-staff');
        }
        available(staffRowButton('30', 'Cancel')).click();
        assert.equal(ui.get(staffName('30')).value, 'Account 30 v1');
        assert.equal(ui.get(staffName('31')).value, 'Peer');
      } else {
        if (!expected.global) ui.edit(note, 'Saved login note');
        ui.edit(staffName('30'), 'Explicit next save');
        available(staffRowButton('30', 'Save changes')).click();
        await until(() => staffWrites(ui).length && !ui.get('#settings-form').inert, 'Explicit Save');
        assert.deepEqual(submittedChanges(ui), [staffPut(rosterAccount('v2'), 'Explicit next save')]);
      }
    }));
}

for (const { boundary, outcome, failedRead, retained, verification, verifiedVersion } of lifecycle.compositionCases()) {
  test(['Settings exploration composition', boundary, outcome, ...verification].join(' '), () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const write = Promise.withResolvers(), reads = [];
      const latest = settingsSnapshot('system');
      latest.version = 'settings-v2';
      latest.stored.configuredSystem.patron.loginNote = latest.ui_text.loginNote = 'Accepted note';
      const account = rosterAccount('v1'), saved = { ...account, displayName: 'Draft', version: 'v2' };
      const list = user => response(200, { users: [user] });
      let initial = true, loads = 0;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings')) {
          if (init.method === 'POST') return response(400, { code: 'settings_invalid', message: 'Settings attempted' });
          loads++;
          return response(200, latest);
        }
        if (pathname.endsWith('/users/30')) return staffWrites(ui).length === 1 ? write.promise : response(400, { code: 'invalid_staff_user' });
        if (!pathname.endsWith('/users')) return;
        if (initial) { initial = false; return list(account); }
        const pending = Promise.withResolvers();
        reads.push({ ...pending, signal: init.signal });
        return pending.promise;
      });
      const reload = ui.get('#settings-refresh'), refresh = ui.get('#staff-refresh'), form = ui.get('#settings-form');
      const status = ui.get('#settings-roster-status'), note = '#patron-login-note', name = staffName('30');
      const click = selector => available(ui.get(selector)).click();
      const edit = (selector, value) => { available(ui.get(selector)); ui.edit(selector, value); };
      let accepted = false;
      const check = (dirty, locked, evidence, writes) => {
        assert.equal(ui.get('#settings-version').value, accepted ? 'settings-v2' : 'settings-v1');
        assert.equal(ui.get(note).value, accepted ? 'Accepted note' : 'Saved login note');
        assert.doesNotMatch(ui.get('#settings-save-detail').textContent, /organization list is unavailable/i);
        assert.equal(ui.get(staffRow('30') + ' .settings-staff-unsaved').hidden, !dirty);
        assert.equal(form.inert, locked);
        assert.equal(actionable(staffRowButton('30', 'Save changes')), dirty && !locked);
        assert.equal(actionable(staffRowButton('30', 'Cancel')), dirty && !locked);
        assert.deepEqual(submittedChanges(ui), writes.map((version, index) =>
          staffPut(rosterAccount(version), index ? 'Next change' : 'Draft')));
        if (!evidence) return assert.equal(status.textContent, '');
        assert.match(status.textContent, /roster/i);
        assert.equal(/staff drafts? (?:were |was |are )?(?:kept|retained)/i.test(status.textContent), dirty, status.textContent);
        if (!actionable(refresh)) assert.doesNotMatch(status.textContent, /refresh roster/i);
        else assert.match(status.textContent, /refresh roster/i);
      };
      const retry = () => {
        const notices = visibleStaffNotices(ui, '#settings-view');
        const control = [refresh, reload].find(actionable);
        assert.ok(control === (form.inert ? reload : refresh), 'Retry must be reachable outside the lock');
        if (control === reload) {
          assert.match(notices, outcome === 'committed' ? /saved|committed/i : /uncertain/i);
          assert.doesNotMatch(notices, /refresh roster/i);
          assert.match(notices, /reload settings/i);
        } else assert.match(notices, /refresh roster/i);
        control.click();
      };
      ui.allowDiscard();
      click('#settings-nav-staff');
      await until(() => ui.get(name), 'Initial roster');
      click(staffRow('30') + ' .settings-staff-summary');
      edit(name, 'Draft');
      click('#settings-discard');
      await until(() => reads.length === 1, 'Configuration staged for roster');
      assert.ok(refresh.disabled);
      check(true, true, false, []);
      staffRowButton('30', 'Save changes').click();
      assert.deepEqual(submittedChanges(ui), []);
      if (failedRead) {
        reads[0].resolve(response(503, { message: 'Roster unavailable' }));
        await until(() => !reload.disabled, 'Failed Discard');
        check(true, false, true, []);
        assert.match(ui.get('#staff-access-status').textContent, /Roster unavailable/);
      } else click('#settings-cancel-loading');
      available(staffRowButton('30', 'Save changes')).click();
      await until(() => staffWrites(ui).length === 1, 'Staff Save admitted');
      if (!failedRead) {
        assert.ok(reads[0].signal.aborted);
        reads[0].resolve(list(rosterAccount('obsolete')));
        await new Promise(resolve => setImmediate(resolve));
      }
      check(true, true, failedRead, ['v1']);
      assert.ok(form.hasAttribute('aria-busy'));
      assert.equal(ui.get(name).value, 'Draft');
      available(reload).click();
      assert.match(ui.get('#settings-message').textContent, /wait/i);
      assert.equal(loads, 1, 'Reload waits for the pending write');
      write.resolve(outcome === 'committed' ? response(200, { user: saved,
        cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } })
        : response(outcome === 'uncertain' ? 503 : 400, { code: outcome === 'uncertain' ? undefined : 'invalid_staff_user', message: 'Save failed' }));
      await until(() => reads.length === 2 || !form.hasAttribute('aria-busy'), 'Save outcome');
      check(retained, verification.length > 0, failedRead, ['v1']);
      for (const [index, result] of verification.entries()) {
        if (!refresh.disabled) retry();
        await until(() => reads.length === index + 2, 'Verification pending');
        check(retained, true, failedRead, ['v1']);
        if (index > 0) {
          const pending = visibleStaffNotices(ui, '#settings-view');
          assert.match(pending, index === 1 ? /Verification unavailable/ : /incomplete/);
          assert.equal(actionable(reload), false);
          if (outcome === 'uncertain') {
            selectSettingsScope(ui, '2');
            assert.equal(ui.get('#settings-scope').value, 'system');
            available(ui.get('[data-view="queue"]')).click();
            await until(() => /before navigating away/.test(ui.get('#app-status').textContent), 'Blocked departure');
          }
          assertCheckingStaff(ui);
        }
        const failed = result !== 'ok';
        reads[index + 1].resolve(result === 'incomplete' ? response(200, { users: [{}] }) : failed ? response(503, { message: 'Verification unavailable' })
          : list(outcome === 'committed' ? saved : account));
        await until(() => !form.hasAttribute('aria-busy') && !reload.disabled && !refresh.disabled, 'Verification settled');
        accepted = !failed && (outcome === 'uncertain' || index > 0);
        check(failed && retained, failed, failed && failedRead, ['v1']);
        const notices = visibleStaffNotices(ui, '#settings-view');
        assert.doesNotMatch(notices + ui.get('#app-status').textContent, /checking staff access/i);
        if (failed) assert.match(notices, result === 'incomplete' ? /incomplete/ : /Verification unavailable/);
        else assert.doesNotMatch(notices, /incomplete|unavailable|uncertain|refresh roster/i);
      }
      if (actionable(staffRowButton('30', 'Cancel'))) {
        assert.match(ui.get('#staff-access-status').textContent, /Save failed/);
        available(staffRowButton('30', 'Cancel')).click();
        check(false, false, failedRead, ['v1']);
        if (failedRead) {
          retry();
          await until(() => reads.length === 2, 'Unlocked roster retry');
          assert.ok(!actionable(staffRowButton('30', 'Cancel')));
          assert.equal(form.inert, false);
          assert.equal(ui.get('#settings-version').value, 'settings-v1');
          reads[1].resolve(list(account));
          await until(() => !refresh.disabled, 'Roster accepted');
        }
      }
      assert.equal(loads, 1 + verification.length - Number(outcome === 'committed'));
      assert.equal(ui.get('.settings-save-bar').hidden, true);
      assert.equal(ui.get(name).value, outcome === 'committed' ? 'Draft' : account.displayName);
      edit(name, 'Next change');
      available(staffRowButton('30', 'Save changes')).click();
      await until(() => staffWrites(ui).length === 2 && !form.inert, 'Next staff version');
      check(true, false, false, ['v1', verifiedVersion]);
      available(staffRowButton('30', 'Cancel')).click();
      click('#settings-nav-patron');
      edit(note, 'Next settings edit');
      click('#settings-save');
      await until(() => staffWrites(ui).length === 3 && !form.inert, 'Accepted catalog permits Save');
      assert.equal(JSON.parse(staffWrites(ui)[2].init.body).version, accepted ? 'settings-v2' : 'settings-v1');
    }));
}

for (const { editor, first, correction, rejection } of lifecycle.feedbackCases()) {
  test('Settings exploration feedback ' + editor + ' ' + first + ' first', () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const users = ['30', '31'].map(id => ({ ...rosterAccount('v1', id), displayName: 'Robin' }));
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return response(200, { users });
        if (pathname.endsWith('/users/30')) return response(409, { code: 'identity_already_exists' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('31')), 'Two same-name accounts');
      const add = editor === 'Add staff';
      const email = id => staffRow(id) + ' input[type="email"]';
      const invalid = ui.get(add ? '#staff-add-email' : email('31'));
      const validate = () => {
        available(ui.get(add ? '#staff-add-toggle' : staffRow('31') + ' .settings-staff-summary')).click();
        if (!add) ui.edit(email('31'), '');
        available(add ? ui.get('#staff-add-submit') : staffRowButton('31', 'Save changes')).click();
        assert.equal(document.activeElement, invalid);
        assertEmailCorrections(invalid);
      };
      if (first === 'validation') validate();
      assert.equal(staffWrites(ui).length, 0);
      available(ui.get(staffRow('30') + ' .settings-staff-summary')).click();
      ui.edit(email('30'), 'duplicate@example.org');
      available(staffRowButton('30', 'Save changes')).click();
      await until(() => /already exists/.test(visibleStaffNotices(ui)), 'Duplicate rejected');
      if (first === 'rejection') validate();
      assertEmailCorrections(invalid);
      assert.ok(visibleStaffNotices(ui).includes(rejection));
      const notice = document.getElementById(invalid.getAttribute('aria-describedby').split(' ').at(-1));
      assert.ok(notice.parentElement.textContent.includes(correction),
        'Correction must identify its editor alongside rejection: ' + visibleStaffNotices(ui));
      ui.edit(email('30'), '30@example.org');
      assert.doesNotMatch(visibleStaffNotices(ui), /already exists/);
      assertEmailCorrections(invalid);
      assert.deepEqual(staffWrites(ui).map(call => JSON.parse(call.init.body).version), ['v1']);
    }));
}

for (const action of ['discard', 'refresh']) {
  test('Settings exploration pending global ' + action + ' survives revisiting Staff Access', () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const pending = Promise.withResolvers();
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (!pathname.endsWith('/users')) return;
        if (++reads === 1) return response(200, { users: [rosterAccount('v1')] });
        return pending.promise;
      });
      const visit = name => available(ui.get('#settings-nav-' + name)).click();
      visit('staff');
      await until(() => ui.get(staffRow('30')), 'Account loaded');
      available(ui.get(staffRow('30') + ' .settings-staff-summary')).click();
      ui.edit(staffName('30'), 'Revert during roster check');
      ui.allowDiscard();
      available(ui.get('#settings-' + action)).click();
      await until(() => reads === 2, 'Global roster check pending');
      assert.equal(actionable(ui.get(staffName('30'))), false);
      visit('patron');
      visit('staff');
      visit('patron');
      const note = ui.get('#patron-login-note');
      assert.equal(actionable(note), false);
      const original = note.value;
      pending.resolve(response(503, { message: 'Roster unavailable' }));
      await until(() => !ui.get('#staff-refresh').disabled && !ui.get('#settings-refresh').disabled, 'Roster failed');
      const visible = visibleStaffNotices(ui, '#settings-view');
      assert.match(visible, /staff roster.*refresh roster/i);
      assert.doesNotMatch(visible, /settings reloaded/i);
      assert.equal(ui.get(staffName('30')).value, 'Revert during roster check');
      ui.edit(staffName('30'), 'Account 30 v1');
      available(note);
      ui.edit('#patron-login-note', 'Newer edit');
      const notice = ui.get('#settings-roster-status');
      assert.match(notice.textContent, /settings edits/i);
      assert.doesNotMatch(notice.textContent, /staff drafts/i);
      ui.edit('#patron-login-note', original);
      assert.doesNotMatch(notice.textContent, /settings edits|staff drafts/i);
      assert.match(notice.textContent, /staff roster.*refresh roster/i);
      assert.equal(reads, 2, 'Category activation reuses the current roster check');
      assert.deepEqual(staffWrites(ui), []);
    }));
}

for (const late of [false, true]) {
  test('Settings exploration roster failure ' + (late ? 'after' : 'before') + ' failed configuration retry', () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const roster = Promise.withResolvers();
      let loads = 0, reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return ++reads === 1 ? response(200, { users: [rosterAccount('v1')] }) : roster.promise;
        if (pathname.endsWith('/settings') && ++loads === 2) return response(503, { message: 'New settings read failed' });
      });
      const reload = ui.get('#settings-refresh'), notice = ui.get('#settings-roster-status');
      ui.allowDiscard();
      available(ui.get('#settings-nav-staff')).click();
      await until(() => ui.get(staffRow('30')), 'Account loaded');
      available(ui.get(staffRow('30') + ' .settings-staff-summary')).click();
      ui.edit(staffName('30'), 'Retain me');
      available(ui.get('#settings-nav-patron')).click();
      available(reload).click();
      await until(() => reads === 2 && !actionable(reload), 'Reload staged configuration');
      const failRoster = async () => {
        roster.resolve(response(503, { message: 'Roster unavailable' }));
        await until(() => !ui.get('#staff-refresh').disabled, 'Roster failed');
      };
      if (!late) await failRoster();
      else available(ui.get('#settings-cancel-loading')).click();
      available(reload).click();
      await until(() => loads === 2 && actionable(reload), 'Retry failed');
      if (late) await failRoster();
      assert.match(ui.get('#settings-message').textContent, /New settings read failed/);
      if (late) assert.equal(notice.textContent, '', 'Canceled roster evidence is obsolete');
      else assert.match(notice.textContent, /roster.*staff drafts.*refresh roster/i);
      assert.doesNotMatch(notice.textContent, /settings reloaded/i);
      assert.equal(ui.get(staffName('30')).value, 'Retain me');
      assert.equal(staffWrites(ui).length, 0);
    }));
}

for (const { change, late, scope, version } of lifecycle.contextCases()) {
  test('Settings exploration context ' + change + ' ' + late, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const old = Promise.withResolvers();
      let loads = 0, signal;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users/30')) return response(400, { code: 'invalid_staff_user', message: 'Save attempted' });
        if (!pathname.endsWith('/users')) return;
        if (++loads !== 2) return response(200, { users: [rosterAccount('v' + loads)] });
        signal = init.signal;
        return old.promise;
      });
      ui.get('#settings-nav-staff').click();
      const field = staffName('30'), summary = staffRow('30') + ' .settings-staff-summary';
      await until(() => ui.get(field), 'Initial account');
      available(ui.get(summary)).click();
      ui.edit(field, 'Original edit');
      ui.allowDiscard();
      available(ui.get('#staff-refresh')).click();
      await until(() => signal, 'Roster held');
      assert.equal(actionable(ui.get(field)), false);
      assert.equal(protectedUnload(ui), true);
      if (change === 'scope') {
        selectSettingsScope(ui, '2');
      } else {
        available(ui.get('[data-view="queue"]')).click();
        await until(() => !ui.get('#queue-view').hidden, 'Left Settings');
        available(ui.get('#settings-view-tab')).click();
      }
      await until(() => ui.get(field)?.value === 'Account 30 v3', 'Fresh context');
      assert.equal(ui.get('#settings-scope').value, scope);
      assert.ok(signal.aborted);
      available(ui.get('#staff-add-toggle')).click();
      available(ui.get('#staff-add-submit')).click();
      const invalid = ui.get('#staff-add-email');
      assertEmailCorrections(invalid);
      old.resolve(late === 'late success' ? response(200, { users: [rosterAccount('v2')] })
        : response(503, { message: 'Obsolete roster' }));
      await new Promise(resolve => setImmediate(resolve));
      assertEmailCorrections(invalid);
      assert.doesNotMatch(visibleStaffNotices(ui), /Obsolete roster/);
      assert.equal(ui.get(field).value, 'Account 30 v3');
      available(ui.get('#staff-add-cancel')).click();
      if (ui.get(summary).getAttribute('aria-expanded') !== 'true') available(ui.get(summary)).click();
      ui.edit(field, 'Fresh edit');
      available(staffRowButton('30', 'Save changes')).click();
      await until(() => !ui.get('#settings-form').inert, 'Current Save settled');
      assert.deepEqual(staffWrites(ui).map(call => JSON.parse(call.init.body).version), [version]);
    }));
}

function assertCheckingStaff(ui) {
  const status = ui.get('#staff-verification-status').textContent;
  assert.match(status, /checking/i);
  assert.doesNotMatch(status + ui.get('#settings-message').textContent + ui.get('#app-status').textContent,
    /reload (?:settings|before|current)|refresh roster/i);
  assert.equal(actionable(ui.get('#staff-refresh')), false);
}

for (const { outcome, version, review, conflict } of lifecycle.reviewCases()) {
  test('Settings exploration recovery ' + outcome + ' absent then ' + version, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const old = Promise.withResolvers(), pending = [];
      let obsolete, loads = 0, saved = rosterAccount('v1', '31');
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings') && !obsolete) { obsolete = init.signal; return old.promise; }
        if (pathname.endsWith('/users')) {
          if (++loads === 1) return response(200, { users: [rosterAccount('v1'), saved] });
          return new Promise(resolve => pending.push(resolve));
        }
        if (pathname.endsWith('/users/31')) {
          if (outcome === 'uncertain' && loads === 1) return response(503, { message: 'Response lost' });
          saved = { ...saved, version: loads === 1 ? 'v2' : 'v3', displayName: JSON.parse(init.body).displayName };
          return response(200, { user: saved, cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
        }
        if (pathname.endsWith('/users/30')) return response(400, { code: 'invalid_staff_user', message: 'Save attempted' });
      });
      const form = ui.get('#settings-form'), reload = ui.get('#settings-refresh');
      const save = id => staffRowButton(id, 'Save changes');
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow('31')), 'Accounts available');
      selectSettingsScope(ui, '2');
      await until(() => obsolete, 'Another scope preparing');
      for (const id of ['30', '31']) {
        available(ui.get(staffRow(id) + ' .settings-staff-summary')).click();
        ui.edit(staffName(id), 'Draft ' + id);
      }
      available(save('31')).click();
      await until(() => pending.length || (form.inert && !form.hasAttribute('aria-busy')), 'Mutation settled or checking roster');
      for (const [index, step] of review.entries()) {
        if (index > 0 || outcome === 'uncertain') available(reload).click();
        await until(() => pending.length === index + 1, 'Review pending');
        assertCheckingStaff(ui);
        assert.ok(form.inert);
        assert.equal(staffWrites(ui).length, 1);
        pending[index](step.result === 'fail' ? response(503, { message: 'Roster unavailable' })
          : response(200, { users: step.result === 'incomplete' ? [saved, {}] : [saved] }));
        await until(() => !form.hasAttribute('aria-busy') && !ui.get('#staff-refresh').disabled, 'Review settled');
        assert.equal(form.inert, Boolean(step.lock));
        assert.equal(ui.get(staffName('30')).value, 'Draft 30');
        assert.equal(save('30').disabled, true);
        if (step.lock) {
          const visible = visibleStaffNotices(ui, '#settings-view');
          assert.match(visible, step.lock === 'committed' ? /saved|committed/i : /uncertain/i);
          assert.match(visible, step.feedback);
        } else {
          assert.match(ui.get(staffRow('30')).textContent, step.feedback);
        }
        if (!index) {
          assert.ok(obsolete.aborted);
          old.resolve(response(503, { message: 'Obsolete context' }));
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(ui.get('#settings-scope').value, 'system');
          assert.doesNotMatch(visibleStaffNotices(ui, '#settings-view'), /Obsolete context/);
          assert.match(visibleStaffNotices(ui, '#settings-view'), step.feedback);
        }
      }
      ui.edit(staffName('31'), 'Second explicit save');
      available(save('31')).click();
      await until(() => pending.length === 4, 'Checking return');
      pending[3](response(200, { users: [rosterAccount(version), saved] }));
      await until(() => !form.inert, 'Account returned');
      assert.equal(ui.get(staffName('30')).value, 'Draft 30');
      assert.equal(save('30').disabled, conflict);
      if (conflict) {
        available(staffRowButton('30', 'Cancel')).click();
        assert.equal(ui.get(staffName('30')).value, 'Account 30 v2');
        ui.edit(staffName('30'), 'Reviewed change');
      }
      available(save('30')).click();
      await until(() => !form.inert, 'Explicit Save after recovery');
      assert.deepEqual(staffWrites(ui).map(call => JSON.parse(call.init.body).version),
        ['v1', outcome === 'committed' ? 'v2' : 'v1', version]);
    }));
}

for (const [first, second] of [['30', '31'], ['31', '30']]) {
  test('Staff Access acceptance keeps independent corrections in Add and rows ' + first + ' then ' + second, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const users = [rosterAccount('v1'), rosterAccount('v1', '31')];
      ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(200, { users }) : undefined);
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(staffRow(second)), 'Both editors available');
      const field = id => staffRow(id) + ' input[type="email"]';
      const a = ui.get(field(first)), b = ui.get(field(second)), add = ui.get('#staff-add-email');
      const help = [a, b, add].map(input => input.getAttribute('aria-describedby'));
      for (const id of [first, second]) {
        ui.get(staffRow(id) + ' .settings-staff-summary').click();
        ui.edit(field(id), '');
        staffRowButton(id, 'Save changes').click();
        assert.equal(document.activeElement, ui.get(field(id)));
      }
      assertEmailCorrections(a, b);
      const secondCorrection = b.getAttribute('aria-describedby');
      const sibling = document.getElementById(secondCorrection.split(' ').at(-1)).parentElement;
      const changes = new window.MutationObserver(() => {});
      changes.observe(sibling, { childList: true, subtree: true, characterData: true });
      staffRowButton(first, 'Save changes').click();
      assert.equal(changes.takeRecords().length, 0, 'Repeat Save does not replay a sibling correction');
      changes.disconnect();
      assert.equal(document.activeElement, a);
      ui.get('#staff-add-toggle').click();
      ui.get('#staff-add-submit').click();
      assert.equal(document.activeElement, add);
      assertEmailCorrections(a, b, add);
      staffRowButton(first, 'Save changes').click();
      assert.equal(document.activeElement, a);
      assertEmailCorrections(a, b, add);
      assert.equal(b.getAttribute('aria-describedby'), secondCorrection);
      a.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.equal(document.activeElement, ui.get(staffRow(first) + ' .settings-staff-summary'));
      assert.equal(a.getAttribute('aria-describedby'), help[0]);
      assert.equal(a.value, '');
      assertEmailCorrections(b, add);
      ui.get('#staff-add-cancel').click();
      assert.equal(add.getAttribute('aria-describedby'), help[2]);
      assertEmailCorrections(b);
      ui.edit(field(second), 'corrected@example.org');
      assert.equal(b.getAttribute('aria-describedby'), help[1]);
      assert.doesNotMatch(ui.get('#settings-staff').textContent, /Email address is required/);
      assert.equal(staffWrites(ui).length, 0);
    }));
}

test('Staff Access acceptance keeps independent corrections on two controls in Add', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(200, { users: [] }) : undefined);
    ui.get('#settings-nav-staff').click();
    await until(() => !ui.get('#staff-refresh').disabled, 'Roster ready');
    ui.get('#staff-add-toggle').click();
    const role = ui.get('#staff-add-role'), email = ui.get('#staff-add-email'), submit = ui.get('#staff-add-submit');
    ui.edit('#staff-add-email', 'new@example.org');
    role.selectedIndex = -1;
    submit.click();
    assert.equal(document.activeElement, role);
    assert.match(staffDescription(role), /select.*role/i);
    ui.edit('#staff-add-email', '');
    submit.click();
    assert.equal(document.activeElement, email);
    assertEmailCorrections(email);
    assert.match(staffDescription(role), /select.*role/i);
    chooseStaffRole(ui, 'staff');
    assert.doesNotMatch(staffDescription(role), /select.*role/i);
    assertEmailCorrections(email);
    assert.equal(staffWrites(ui).length, 0);
  }));

test('Staff Access acceptance keeps independent corrections through a shared roster refresh', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    const users = ['30', '31', '32'].map(id => ({ ...rosterAccount('v1', id), active: false, userPrincipalName: null }));
    const pending = Promise.withResolvers();
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users')) return ++reads === 1 ? response(200, { users }) : pending.promise;
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('32')), 'Inactive editors available');
    ui.get('#staff-show-inactive').click();
    const emails = users.map(({ id }) => {
      ui.get(staffRow(id) + ' .settings-staff-summary').click();
      ui.edit(staffRow(id) + ' input[type="text"]', 'Discard ' + id);
      return ui.get(staffRow(id) + ' input[type="email"]');
    });
    for (const { id } of users) staffRowButton(id, 'Save changes').click();
    assertEmailCorrections(...emails);
    ui.allowDiscard();
    ui.get('#staff-refresh').click();
    await until(() => reads === 2, 'Authorized refresh pending');
    for (const { id } of users) assert.equal(actionable(staffRowButton(id, 'Save changes')), false);
    pending.resolve(response(200, { users: [users[0], users[1], { ...users[2], version: 'v2', userPrincipalName: 'fixed@example.org' }] }));
    await until(() => !ui.get('#staff-refresh').disabled, 'Roster applied');
    assert.equal(protectedUnload(ui), false);
    for (const { id, displayName } of users) assert.equal(ui.get(staffRow(id) + ' input[type="text"]').value, displayName);
    assert.equal(emails[2].value, 'fixed@example.org');
    assert.doesNotMatch(staffDescription(emails[2]), /required/);
    assertEmailCorrections(emails[0], emails[1]);
    assert.equal(staffWrites(ui).length, 0);
  }));

test('Staff Access acceptance rechecks independent retained drafts when missing accounts return', () =>
  fixture('?stage=settings&settingsScope=2', async ui => {
    const users = ['30', '31', '32', '33'].map(id => rosterAccount('v1', id));
    const changed = rosterAccount('v2', '32');
    let reads = 0, peer = users[1];
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/users')) {
        reads++;
        return response(200, { users: reads === 1 ? users : reads === 2 ? [peer] : [users[0], peer, changed, users[3]] });
      }
      if (pathname.endsWith('/users/31')) {
        peer = { ...peer, displayName: JSON.parse(init.body).displayName, version: 'v' + (reads + 1) };
        return response(200, { user: peer, cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
      }
      if (init.method === 'PUT') return response(409, { code: 'identity_already_exists' });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('33')), 'Library roster loaded');
    const name = id => staffRow(id) + ' input[type="text"]';
    const save = id => staffRowButton(id, 'Save changes');
    const cancel = id => staffRowButton(id, 'Cancel');
    for (const { id } of users) {
      ui.get(staffRow(id) + ' .settings-staff-summary').click();
      ui.edit(name(id), 'Draft ' + id);
    }
    const form = ui.get('#settings-form');
    save('31').click();
    await until(() => reads === 2 && !form.inert, 'Peer save removes three accounts from the roster');
    for (const id of ['30', '32', '33']) {
      assert.match(ui.get(staffRow(id)).textContent, /no longer in the current roster.*Cancel to discard/);
      assert.equal(ui.get(name(id)).value, 'Draft ' + id);
      assert.ok(save(id).matches(':disabled') && cancel(id).matches(':enabled'));
    }
    cancel('33').click();
    assert.equal(ui.get(staffRow('33')), null);
    assert.equal(protectedUnload(ui), true);
    assert.match(ui.get('#settings-staff').textContent, /Draft discarded/);
    ui.edit(name('31'), 'Second save');
    save('31').click();
    await until(() => reads === 3 && !form.inert, 'Second peer save returns all three accounts');
    assert.equal(ui.get(name('33')).value, users[3].displayName, 'Discarded drafts never come back');
    assert.doesNotMatch(ui.get('#settings-staff').textContent, /Draft discarded|no longer in the current roster/);
    for (const id of ['30', '32']) assert.equal(ui.get(name(id)).value, 'Draft ' + id);
    assert.ok(save('30').matches(':enabled'), 'An unchanged account can save the original draft');
    assert.match(ui.get(staffRow('32')).textContent, /changed elsewhere.*Cancel to load/);
    assert.ok(save('32').matches(':disabled'), 'A changed version requires Cancel before a new Save');
    assert.match(ui.get('#settings-save-detail').textContent, /(?:changed|conflict).*Cancel.*(?:other|editable).*save/is);
    cancel('32').click();
    assert.equal(ui.get(name('32')).value, changed.displayName);
    assert.equal(ui.get(name('30')).value, 'Draft 30');
    assert.equal(protectedUnload(ui), true);
    ui.edit(name('32'), 'New edit');
    for (const [id, count] of [['30', 3], ['32', 4]]) {
      assert.ok(save(id).matches(':enabled'));
      save(id).click();
      await until(() => staffWrites(ui).length === count && !form.inert, 'Explicit Save of ' + id);
    }
    assert.deepEqual(staffWrites(ui).map(({ url, init }) => {
      const { displayName, version } = JSON.parse(init.body);
      return [init.method, url, displayName, version];
    }), [
      ['PUT', '/api/asap/staff/users/31', 'Draft 31', 'v1'],
      ['PUT', '/api/asap/staff/users/31', 'Second save', 'v2'],
      ['PUT', '/api/asap/staff/users/30', 'Draft 30', 'v1'],
      ['PUT', '/api/asap/staff/users/32', 'New edit', 'v2']
    ]);
  }));

test('Staff Access acceptance retires discarded absence guidance on Settings Reload', () =>
  fixture('?stage=settings&settingsScope=2', async ui => {
    const missing = rosterAccount('v1'), peer = rosterAccount('v1', '31');
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users/31')) return response(409, { code: 'stale_version' });
      if (pathname.endsWith('/users')) return response(200, { users: ++reads === 2 ? [peer] : [missing, peer] });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('31')), 'Both accounts ready');
    for (const id of ['30', '31']) {
      ui.get(staffRow(id) + ' .settings-staff-summary').click();
      ui.edit(staffRow(id) + ' input[type="text"]', 'Draft ' + id);
    }
    staffRowButton('31', 'Save changes').click();
    await until(() => reads === 2 && !ui.get('#settings-form').inert, 'Preserving read accepted');
    staffRowButton('31', 'Cancel').click();
    staffRowButton('30', 'Cancel').click();
    assert.equal(ui.get(staffRow('30')), null);
    assert.equal(protectedUnload(ui), false);
    assert.match(visibleStaffNotices(ui), /discarded/i);
    ui.get('#settings-refresh').click();
    await until(() => reads === 3 && ui.get(staffRow('30')), 'Reload returns discarded account');
    assert.equal(ui.get(staffRow('30') + ' input[type="text"]').value, missing.displayName);
    assert.doesNotMatch(visibleStaffNotices(ui), /no longer in the current roster/);
    assert.equal(staffWrites(ui).length, 1);
  }));

test('Staff Access acceptance targets Add email and role without losing roster feedback', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(503, { message: 'Roster unavailable' }) : undefined);
    ui.get('#settings-nav-staff').click();
    const panel = ui.get('#settings-staff'), submit = ui.get('#staff-add-submit');
    const email = ui.get('#staff-add-email'), role = ui.get('#staff-add-role'), library = ui.get('#staff-add-organization');
    await until(() => panel.textContent.includes('Roster unavailable'), 'Roster failed');
    ui.get('#staff-add-toggle').click();
    const checkValidation = (control, correction) => {
      submit.click();
      assert.equal(document.activeElement, control);
      assert.match(staffDescription(control), correction);
      const live = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]')]
        .filter(node => !node.closest('[hidden], [inert], [aria-hidden="true"], [aria-live="off"]'));
      assert.ok(live.some(node => correction.test(node.textContent)), 'Announce the new correction');
      assert.match(panel.textContent, /Roster unavailable/);
    };
    checkValidation(email, /Email address is required/);
    assert.match(staffDescription(email), /Used for sign-in and notifications/);
    ui.edit('#staff-add-email', 'new@example.org');
    assert.doesNotMatch(staffDescription(email), /required/);
    assert.doesNotMatch(panel.textContent, /Email address is required/);
    // Every normal role option has a value. Exercise the no-selection submission boundary.
    role.selectedIndex = -1;
    checkValidation(role, /select.*role/i);
    assert.doesNotMatch(staffDescription(library), /select.*role/i);
    chooseStaffRole(ui, 'staff');
    assert.doesNotMatch(staffDescription(role), /select.*role/i);
    assert.doesNotMatch(panel.textContent, /Select a role/);
    assert.match(panel.textContent, /Roster unavailable/);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }));

function assertNoLibraryAvailable(control) {
  const description = staffDescription(control);
  assert.match(description, /no active library/i);
  assert.doesNotMatch(description, /select|choose/i);
  assert.ok([...control.options].every(option => option.disabled));
}

for (const role of ['admin', 'super_admin']) {
  test('Staff Access last library rejected for ' + role, () =>
    fixture('?stage=settings&settingsScope=2', async ui => {
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users')) return init.method === 'POST'
          ? response(409, { code: 'organization_inactive' }) : response(200, { users: [] });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => !ui.get('#staff-refresh').disabled, 'Roster ready');
      for (const email of ['first@example.org', 'fresh@example.org']) {
        available(ui.get('#staff-add-toggle')).click();
        ui.edit('#staff-add-email', email);
        available(ui.get('#staff-add-submit')).click();
        await until(() => !ui.get('#settings-form').inert, 'Submission settled');
        assertNoLibraryAvailable(ui.get('#staff-add-organization'));
        assert.equal(staffWrites(ui).length, 1);
        available(ui.get('#staff-add-cancel')).click();
      }
    }, { staff: { role, organizationId: role === 'admin' ? 2 : 1 }, organizations: defaultOrganizations.slice(0, 2) }));
}

test('Staff Access acceptance retires Library validation on role correction and catalog replacement', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(200, { users: [] }) : undefined);
    ui.get('#settings-nav-staff').click();
    await until(() => !ui.get('#staff-refresh').disabled, 'Roster ready');
    ui.get('#staff-add-toggle').click();
    ui.edit('#staff-add-email', 'new@example.org');
    const library = ui.get('#staff-add-organization'), role = ui.get('#staff-add-role');
    const validate = () => {
      ui.get('#staff-add-submit').click();
      assert.equal(document.activeElement, library);
      assertNoLibraryAvailable(library);
      assert.doesNotMatch(staffDescription(role), /no active library/i);
    };
    validate();
    chooseStaffRole(ui, 'super_admin');
    assert.equal(library.disabled, true);
    assert.doesNotMatch(staffDescription(library), /no active library/i);
    chooseStaffRole(ui, 'staff');
    validate();
    ui.setOrganizations(defaultOrganizations);
    ui.allowDiscard();
    ui.get('#settings-refresh').click();
    await until(() => library.value === '2' && !ui.get('#staff-refresh').disabled, 'Eligible library accepted');
    assert.deepEqual(staffCreation(ui), ['', 'staff', '2']);
    assert.doesNotMatch(staffDescription(library), /no active library/i);
    assert.doesNotMatch(ui.get('#settings-staff').textContent, /no active library/i);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }, { organizations: organizationCatalog([libraryOrganization(2, 'Inactive', false)]) }));

test('Staff Access feedback retires unavailable library validation with Create', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    ui.setApi(({ pathname }) => pathname.endsWith('/users') ? response(200, { users: [] }) : undefined);
    ui.get('#settings-nav-staff').click();
    await until(() => !ui.get('#staff-refresh').disabled, 'No eligible libraries');
    ui.get('#staff-add-toggle').click();
    assert.deepEqual(staffCreation(ui), ['', 'staff', '']);
    ui.edit('#staff-add-email', 'draft@example.org');
    ui.get('#staff-add-submit').click();
    assert.match(ui.get('#staff-access-status').textContent, /no active library/i);
    chooseStaffRole(ui, 'super_admin');
    assert.equal(ui.get('#staff-access-status').textContent, '');
    chooseStaffRole(ui, 'staff');
    ui.get('#staff-add-submit').click();
    assert.match(ui.get('#staff-access-status').textContent, /no active library/i);
    ui.get('#staff-add-cancel').click();
    assert.equal(ui.get('#staff-access-status').textContent, '');
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }, { organizations: organizationCatalog([libraryOrganization(2, 'Inactive', false)]) }));

test('Staff Access feedback for an incomplete explicit roster keeps the authorized Create draft', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users')) return response(200, { users: [rosterAccount(++reads === 2 ? '' : 'v' + reads)] });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get('.settings-staff-row'), 'Roster ready');
    ui.get('#staff-add-toggle').click();
    chooseStaffRole(ui, 'admin');
    ui.edit('#staff-add-organization', '3');
    ui.edit('#staff-add-email', 'kept@example.org');
    ui.allowDiscard();
    ui.get('#staff-refresh').click();
    await until(() => reads === 2 && !ui.get('#staff-refresh').disabled, 'Incomplete roster');
    assert.match(ui.get('#staff-access-status').textContent, /incomplete/);
    assert.deepEqual(staffCreation(ui), ['kept@example.org', 'admin', '3']);
    assert.match(ui.get('.settings-staff-row').textContent, /Account 30 v1/);
    ui.get('#staff-refresh').click();
    await until(() => /Account 30 v3/.test(ui.get('.settings-staff-row').textContent), 'Complete roster');
    assert.deepEqual(staffCreation(ui), ['', 'staff', '2']);
    assert.equal(ui.get('#staff-access-status').textContent, '');
  }));

for (const scenario of ['failed refresh', 'deactivation']) {
  test('Staff Access feedback avoids false conflict guidance after ' + scenario, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      let reads = 0, writes = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users/30')) {
          writes++;
          return response(409, { code: 'stale_version' });
        }
        if (pathname.endsWith('/users')) {
          if (++reads === 2 && scenario === 'failed refresh') return response(503, { message: 'Roster unavailable' });
          return response(200, { users: [rosterAccount('v' + reads)] });
        }
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-row'), 'Roster ready');
      ui.get('.settings-staff-summary').click();
      ui.allowDiscard();
      const save = scenario === 'failed refresh', status = ui.get('#staff-access-status');
      if (save) ui.edit('.settings-staff-row input[type="text"]', 'Retained');
      const buttons = ui.get('.settings-staff-row').querySelectorAll('button');
      [...buttons].find(button => button.textContent === (save ? 'Save changes' : 'Deactivate')).click();
      await until(() => reads === 2 && !ui.get('#settings-form').inert, 'Rejected change');
      assert.match(status.textContent, /409/);
      if (save) {
        assert.doesNotMatch(status.textContent, /refreshed roster/);
        assert.match(status.textContent, /Roster unavailable/);
        assert.equal(ui.get('.settings-staff-row input[type="text"]').value, 'Retained');
      } else assert.doesNotMatch(status.textContent, /draft/);
      ui.get('#settings-refresh').click();
      await until(() => /Account 30 v3/.test(ui.get('.settings-staff-row').textContent), 'Current roster');
      assert.equal(status.textContent, '');
      assert.equal(writes, 1);
    }));
}

test('Staff Access feedback releases pending roster controls when a rejected Create cancels the read', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    const late = Promise.withResolvers();
    let signal;
    ui.setApi(({ pathname, init }) => {
      if (!pathname.endsWith('/users')) return;
      if (init.method === 'POST') return response(400, { code: 'invalid_staff_user', message: 'The staff access values are invalid.' });
      signal = init.signal;
      return late.promise;
    });
    ui.get('#settings-nav-staff').click();
    await until(() => signal, 'Roster pending');
    ui.get('#staff-add-toggle').click();
    ui.edit('#staff-add-email', 'rejected@example.org');
    ui.get('#staff-add-submit').click();
    const status = ui.get('#staff-access-status');
    await until(() => /staff access values are invalid/.test(status.textContent), 'Create rejected');
    assert.equal(signal.aborted, true);
    late.resolve(response(503, { message: 'Obsolete read failure' }));
    await settle();
    assert.match(status.textContent, /staff access values are invalid/);
    assert.equal(ui.get('#staff-refresh').disabled, false);
    ui.get('#staff-add-cancel').click();
    assert.equal(status.textContent, '');
  }));

test('Staff Access review keeps uncertain Create locked through incomplete or mismatched rosters', () =>
  fixture('?stage=settings&settingsScope=3', async ui => {
    const account = { ...rosterAccount('v3'), organizationId: 3 };
    let roster = [account], writes = 0, reads = 0;
    ui.setApi(({ pathname, init }) => {
      if (!pathname.endsWith('/users')) return;
      if (init.method === 'POST') {
        writes++;
        return response(503, {});
      }
      reads++;
      return response(200, { users: roster });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get('.settings-staff-row'), 'Accepted roster');
    ui.get('#staff-add-toggle').click();
    ui.edit('#staff-add-email', 'held@example.org');
    chooseStaffRole(ui, 'super_admin');
    ui.get('#staff-add-submit').click();
    await until(() => /uncertain/.test(ui.get('#settings-message').textContent), 'Uncertain Create');
    ui.allowDiscard();
    const form = ui.get('#settings-form'), refresh = ui.get('#settings-refresh');
    const reload = async users => {
      roster = users;
      const previous = reads;
      refresh.click();
      await until(() => reads > previous && !refresh.disabled, 'Explicit review');
    };
    for (const invalid of [[{ id: '31', version: 'v3' }], [{ ...account, active: 'false' }],
      [{ ...account, role: 'super_admin' }], [rosterAccount('v4')], [account, { ...account, version: 'v4' }]]) {
      await reload(invalid);
      assert.equal(form.inert, true);
      assert.deepEqual(staffCreation(ui), ['held@example.org', 'super_admin', '1']);
      assert.match(ui.get('#staff-access-status').textContent, /incomplete/);
      assert.match(ui.get('.settings-staff-row').textContent, /Account 30 v3/);
    }
    await reload([{ ...account, version: 'v5', displayName: 'Current' }]);
    assert.equal(form.inert, false);
    assert.equal(ui.get('#staff-access-status').textContent, '');
    assert.deepEqual(staffCreation(ui), ['', 'staff', '3']);
    assert.match(ui.get('.settings-staff-row').textContent, /Current/);
    assert.equal(writes, 1);
  }));

for (const source of ['staff', 'settings']) {
  test('Staff Access review preserves applicable Add email validation during ' + source + ' refresh', () =>
    fixture('?stage=settings&settingsScope=3', async ui => {
      const pending = Promise.withResolvers();
      let delayed, reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/settings') && delayed === 'settings') return pending.promise;
        if (pathname.endsWith('/users')) {
          reads++;
          if (delayed === 'staff') return pending.promise;
          return response(200, { users: [] });
        }
      });
      ui.get('#settings-nav-staff').click();
      await until(() => reads === 1 && !ui.get('#staff-refresh').disabled, 'Ready');
      ui.get('#staff-add-toggle').click();
      ui.get('#staff-add-submit').click();
      const correction = ui.get('#staff-add-email').getAttribute('aria-describedby');
      delayed = source;
      const refresh = ui.get('#' + source + '-refresh');
      refresh.click();
      await until(() => refresh.disabled, 'Refresh pending');
      assert.equal(actionable(ui.get('#staff-add-submit')), false);
      ui.get('#staff-add-submit').click();
      assert.equal(ui.get('#staff-add-email').getAttribute('aria-describedby'), correction);
      const status = ui.get('#staff-access-status');
      assert.equal(status.textContent, 'Email address is required.');
      pending.resolve(response(200, source === 'staff' ? { users: [] } : settingsSnapshot('3')));
      await until(() => reads === 2 && !refresh.disabled && !ui.get('#staff-refresh').disabled, 'Replacement accepted');
      assert.equal(ui.get('#staff-add-form').hidden, false);
      assert.equal(status.textContent, 'Email address is required.');
      ui.edit('#staff-add-email', 'new@example.org');
      assert.equal(status.textContent, '');
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }));
}

for (const scope of ['system', '2']) {
  test('Staff Access review skips inactive Create choices in ' + scope, () =>
    fixture('?stage=settings&settingsScope=' + scope, async ui => {
      const writes = [];
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/users')) return;
        if (init.method !== 'POST') return response(200, { users: [rosterAccount('v1')] });
        writes.push(JSON.parse(init.body));
        return response(409, { code: 'identity_already_exists' });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-row'), 'Existing account in inactive library');
      assert.equal(ui.get('.settings-staff-row select[aria-label^="Library"]').value, '2');
      ui.get('#staff-add-toggle').click();
      chooseStaffRole(ui, 'super_admin');
      ui.get('#staff-add-cancel').click();
      ui.get('#staff-add-toggle').click();
      ui.edit('#staff-add-email', 'fresh@example.org');
      ui.get('#staff-add-submit').click();
      await until(() => writes.length === 1, 'Submit after Cancel');
      assert.deepEqual(writes, [{ email: 'fresh@example.org', role: 'staff', organizationId: 3 }]);
      assert.deepEqual([...ui.get('#staff-add-organization').options].map(option => option.value), ['3']);
    }, { organizations: organizationCatalog([libraryOrganization(2, 'A', false), libraryOrganization(3, 'B')]) }));
}

for (const result of ['503', 'incomplete', 'interrupted', 'corrected', 'canceled']) {
  test('Staff Access checkpoint validation during ' + result + ' read', () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const pending = Promise.withResolvers();
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return ++reads === 2 ? pending.promise : response(200, { users: [rosterAccount('v' + reads)] });
      });
      const refresh = ui.get('#staff-refresh'), status = ui.get('#staff-access-status');
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-row'), 'Ready');
      ui.get('#staff-add-toggle').click();
      const email = ui.get('#staff-add-email'), help = email.getAttribute('aria-describedby');
      const description = () => email.getAttribute('aria-describedby').split(/\s+/).map(id => ui.get('#' + id).textContent).join(' ');
      ui.get('#settings-nav-patron').click();
      ui.get('#settings-nav-staff').click();
      await until(() => reads === 2, 'Delayed automatic roster');
      ui.get('#staff-add-submit').click();
      assert.equal(document.activeElement, email);
      assert.equal(status.textContent, 'Email address is required.');
      const correction = document.getElementById(email.getAttribute('aria-describedby').split(' ').at(-1));
      const liveRegion = correction.closest('[role="status"]');
      if (result === 'corrected') ui.edit('#staff-add-email', 'fixed@example.org');
      if (result === 'interrupted') {
        ui.get('.settings-staff-summary').click();
        ui.edit('.settings-staff-row input[type="text"]', 'Changed');
      }
      pending.resolve(result === 'incomplete' ? response(200, { users: [{}] }) : result === 'interrupted'
        ? response(200, { users: [] }) : response(503, { message: 'Roster unavailable' }));
      await until(() => !refresh.disabled, 'Read settled');
      const failure = result === 'incomplete' ? /incomplete/ : result === 'interrupted' ? /not applied/ : /Roster unavailable/;
      assert.match(status.textContent, failure);
      if (result !== 'corrected') assert.ok(correction.closest('[role="status"]') === liveRegion, 'Do not replay unchanged guidance in another region');
      if (result !== 'corrected') assert.match(description(), /Email address is required/);
      if (result === 'interrupted') {
        assert.equal(ui.get('.settings-staff-row input[type="text"]').value, 'Changed');
        ui.edit('.settings-staff-row input[type="text"]', 'Account 30 v1');
      }
      if (result === 'corrected' || result === 'canceled') {
        assert.equal(email.value, result === 'corrected' ? 'fixed@example.org' : '');
        if (result === 'corrected') assert.equal(email.getAttribute('aria-describedby'), help);
        ui.get('#staff-add-cancel').click();
        assert.match(status.textContent, failure);
      }
      refresh.click();
      await until(() => reads === 3 && !refresh.disabled, 'Successful retry');
      assert.doesNotMatch(status.textContent, failure);
      if (result !== 'corrected' && result !== 'canceled') {
        assert.equal(ui.get('#staff-add-form').hidden, false);
        assert.equal(status.textContent, 'Email address is required.');
        assert.match(description(), /Email address is required/);
        ui.edit('#staff-add-email', 'fixed@example.org');
      }
      assert.equal(email.getAttribute('aria-describedby'), help);
      assert.equal(status.textContent, '');
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      assert.equal(ui.calls.some(call => call.init.method === 'PUT'), false);
    }));
}

for (const outcome of ['unchanged', 'corrected', 'removed', 'failed', 'incomplete']) {
  test('Staff Access acceptance rechecks email validation after authorized refresh: ' + outcome, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const inactive = { ...rosterAccount('v1'), active: false, userPrincipalName: null };
      const pending = Promise.withResolvers();
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) return ++reads === 1 ? response(200, { users: [inactive] }) : pending.promise;
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-summary'), 'Inactive account loaded');
      ui.get('#staff-show-inactive').click();
      ui.get('.settings-staff-summary').click();
      const email = ui.get('.settings-staff-row input[type="email"]'), help = email.getAttribute('aria-describedby');
      const name = '.settings-staff-row input[type="text"]', refresh = ui.get('#staff-refresh');
      const save = [...ui.get('.settings-staff-row').querySelectorAll('button')].find(button => button.textContent === 'Save changes');
      ui.edit(name, 'Discard only after success');
      save.click();
      assert.equal(document.activeElement, email);
      const description = email.getAttribute('aria-describedby');
      ui.allowDiscard();
      refresh.click();
      await until(() => reads === 2, 'Confirmed refresh pending');
      assert.equal(ui.confirms.length, 1);
      assert.equal(actionable(save), false);
      save.click();
      const required = /Email address is required/;
      assert.equal(email.getAttribute('aria-describedby'), description);
      assert.ok(document.activeElement === ui.get('#settings-cancel-loading'));
      assert.match(staffDescription(email), required);
      const corrected = { ...inactive, version: 'v2', userPrincipalName: 'corrected@example.org' };
      const users = outcome === 'removed' ? [] : [outcome === 'corrected' ? corrected :
        outcome === 'incomplete' ? { ...corrected, version: '' } : inactive];
      pending.resolve(outcome === 'failed' ? response(503, { message: 'Roster unavailable' }) : response(200, { users }));
      await until(() => !refresh.disabled, 'Authoritative read settled');
      const rejected = outcome === 'failed' || outcome === 'incomplete';
      assert.equal(protectedUnload(ui), rejected);
      if (outcome === 'removed') {
        assert.equal(ui.get('[data-staff-id="30"]'), null);
        assert.equal(email.isConnected, false);
      } else {
        assert.equal(ui.get(name).value, rejected ? 'Discard only after success' : inactive.displayName);
        assert.equal(email.value, outcome === 'corrected' ? corrected.userPrincipalName : '');
        assert.ok(document.activeElement === refresh);
      }
      const panel = ui.get('#settings-staff');
      if (outcome === 'removed' || outcome === 'corrected') {
        assert.equal(email.getAttribute('aria-describedby'), help);
        assert.doesNotMatch(panel.textContent, required);
      } else {
        assert.match(staffDescription(email), /Used for sign-in and notifications/);
        assert.match(staffDescription(email), required);
        assert.match(panel.textContent, required);
        if (rejected) assert.match(panel.textContent, outcome === 'failed' ? /Roster unavailable/ : /incomplete/);
      }
      assert.equal(ui.calls.some(call => postedCommand(call) || ['PUT', 'DELETE'].includes(call.init.method)), false);
    }));
}

function visibleStaffNotices(ui, selector = '#settings-staff') {
  return [...ui.get(selector).querySelectorAll('[role="status"], [aria-live="polite"]')]
    .filter(node => {
      if (node.closest('[hidden], [aria-hidden="true"], [aria-live="off"], [inert]')) return false;
      // JSDOM does not reflect the inert property into an attribute.
      for (let owner = node; owner; owner = owner.parentElement) {
        if (owner.inert) return false;
      }
      return true;
    })
    .map(node => node.textContent).join(' ');
}

for (const source of ['staff', 'settings']) {
  test('Staff Access acceptance keeps unchanged Add email on role reset via ' + source, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/users')) {
          reads++;
          return response(200, { users: [] });
        }
      });
      ui.get('#settings-nav-staff').click();
      await until(() => reads === 1 && !ui.get('#staff-refresh').disabled, 'Roster ready');
      ui.get('#staff-add-toggle').click();
      chooseStaffRole(ui, 'admin');
      ui.get('#staff-add-submit').click();
      const email = ui.get('#staff-add-email');
      assertEmailCorrections(email);
      ui.allowDiscard();
      ui.get('#' + source + '-refresh').click();
      await until(() => reads === 2 && !ui.get('#staff-refresh').disabled, 'New roster');
      assert.equal(ui.get('#staff-add-role').value, 'staff');
      assert.equal(email.value, '');
      assertEmailCorrections(email);
    }));
}

test('Staff Access acceptance waits for a complete roster before discarding rejected and invalid edits on Reload', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    const users = [rosterAccount('v1'), rosterAccount('v1', '31')];
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users/30')) return response(409, { code: 'identity_already_exists' });
      if (pathname.endsWith('/users')) return response(200, { users: ++reads === 3 ? [{}] : users });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('31')), 'Both accounts ready');
    const email = id => staffRow(id) + ' input[type="email"]';
    for (const { id } of users) ui.get(staffRow(id) + ' .settings-staff-summary').click();
    ui.edit(email('30'), 'duplicate@example.org');
    staffRowButton('30', 'Save changes').click();
    await until(() => reads === 2 && !ui.get('#settings-form').inert, 'Duplicate rejected');
    ui.edit(email('31'), '');
    staffRowButton('31', 'Save changes').click();
    ui.allowDiscard();
    ui.get('#settings-refresh').click();
    await until(() => reads === 3 && !ui.get('#staff-refresh').disabled, 'Incomplete roster');
    assert.equal(protectedUnload(ui), true);
    assert.equal(ui.get(email('30')).value, 'duplicate@example.org');
    assert.equal(ui.get(email('31')).value, '');
    assertEmailCorrections(ui.get(email('31')));
    assert.match(visibleStaffNotices(ui), /already exists/);
    assert.match(visibleStaffNotices(ui), /incomplete/);
    ui.get('#settings-refresh').click();
    await until(() => reads === 4 && !ui.get('#staff-refresh').disabled, 'Complete roster');
    assert.equal(protectedUnload(ui), false);
    for (const user of users) assert.equal(ui.get(email(user.id)).value, user.userPrincipalName);
    assert.doesNotMatch(visibleStaffNotices(ui), /already exists|incomplete|required/);
    assert.equal(staffWrites(ui).length, 1);
  }));

test('Staff Access acceptance keeps a failed roster and a sibling rejection through unavailable Cancel', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    const first = rosterAccount('v1'), second = rosterAccount('v1', '31');
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users/31')) return response(409, { code: 'identity_already_exists' });
      if (!pathname.endsWith('/users')) return;
      if (++reads === 3) return response(503, { message: 'Roster unavailable' });
      return response(200, { users: reads === 1 ? [first, second] : [second] });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('31')), 'Both accounts ready');
    for (const id of ['30', '31']) ui.get(staffRow(id) + ' .settings-staff-summary').click();
    ui.edit(staffRow('30') + ' input[type="text"]', 'Retained');
    ui.edit(staffRow('31') + ' input[type="email"]', 'duplicate@example.org');
    staffRowButton('31', 'Save changes').click();
    await until(() => reads === 2 && !ui.get('#settings-form').inert, 'Conflict roster accepted');
    assert.match(ui.get(staffRow('30')).textContent, /no longer in the current roster/);
    assert.match(visibleStaffNotices(ui), /already exists/);
    const refresh = ui.get('#staff-refresh');
    ui.allowDiscard();
    refresh.click();
    await until(() => reads === 3 && !refresh.disabled, 'Explicit refresh failed');
    staffRowButton('30', 'Cancel').focus();
    staffRowButton('30', 'Cancel').click();
    assert.equal(ui.get(staffRow('30')), null);
    assert.equal(document.activeElement, refresh);
    assert.match(visibleStaffNotices(ui), /discarded/i);
    assert.match(visibleStaffNotices(ui), /Roster unavailable/);
    assert.match(visibleStaffNotices(ui), /already exists/);
    staffRowButton('31', 'Cancel').click();
    assert.doesNotMatch(visibleStaffNotices(ui), /already exists/);
    assert.match(visibleStaffNotices(ui), /Roster unavailable/);
    refresh.click();
    await until(() => reads === 4 && !refresh.disabled, 'Current roster accepted');
    assert.doesNotMatch(visibleStaffNotices(ui), /Roster unavailable/);
    assert.deepEqual(staffWrites(ui).map(call => JSON.parse(call.init.body).version), ['v1']);
  }));

test('Staff Access acceptance keeps a rejected identity through another row Save and Cancel', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    const users = [rosterAccount('v1'), rosterAccount('v2', '31')];
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users')) return response(200, { users });
      if (pathname.endsWith('/users/30')) return response(409, { code: 'identity_already_exists' });
      if (pathname.endsWith('/users/31')) return response(400, { code: 'invalid_staff_user', message: 'Invalid staff access values' });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get(staffRow('31')), 'Both accounts ready');
    for (const { id } of users) {
      ui.get(staffRow(id) + ' .settings-staff-summary').click();
      ui.edit(staffRow(id) + ' input[type="email"]', 'changed' + id + '@example.org');
      staffRowButton(id, 'Save changes').click();
      await until(() => !ui.get('#settings-form').inert, 'Rejection for account ' + id);
      assert.match(visibleStaffNotices(ui), /already exists/);
    }
    assert.match(visibleStaffNotices(ui), /Invalid staff access values/);
    ui.get('#staff-add-toggle').click();
    ui.get('#staff-add-submit').click();
    assertEmailCorrections(ui.get('#staff-add-email'));
    assert.match(visibleStaffNotices(ui), /already exists/);
    assert.match(visibleStaffNotices(ui), /Invalid staff access values/);
    staffRowButton('31', 'Cancel').click();
    assertEmailCorrections(ui.get('#staff-add-email'));
    assert.doesNotMatch(visibleStaffNotices(ui), /Invalid staff access values/);
    assert.match(visibleStaffNotices(ui), /already exists/);
    ui.edit(staffRow('30') + ' input[type="text"]', 'Still rejected');
    assert.match(visibleStaffNotices(ui), /already exists/);
    ui.edit(staffRow('30') + ' input[type="email"]', 'different@example.org');
    assert.doesNotMatch(visibleStaffNotices(ui), /already exists/);
    assert.deepEqual(staffWrites(ui).map(call => JSON.parse(call.init.body).version), ['v1', 'v2']);
  }));

for (const action of ['change identity', 'retry', 'Cancel']) {
  test('Staff Access acceptance separates a duplicate Add from a failed conflict read until ' + action, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const retry = Promise.withResolvers();
      let reads = 0, writes = 0;
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/users')) return;
        if (init.method === 'POST') return ++writes === 1 ? response(409, { code: 'identity_already_exists' }) : retry.promise;
        if (++reads === 2) return response(503, { message: 'Conflict check unavailable' });
        return response(200, { users: [] });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => reads === 1 && !ui.get('#staff-refresh').disabled, 'Add ready');
      ui.get('#staff-add-toggle').click();
      ui.edit('#staff-add-email', 'duplicate@example.org');
      const submit = ui.get('#staff-add-submit'), form = ui.get('#settings-form');
      submit.click();
      await until(() => reads === 2 && !form.inert, 'Rejected Add and failed verification');
      assert.match(visibleStaffNotices(ui), /already exists/);
      assert.match(visibleStaffNotices(ui), /Conflict check unavailable/);
      assert.doesNotMatch(visibleStaffNotices(ui), /refreshed roster/);
      chooseStaffRole(ui, 'admin');
      assert.match(visibleStaffNotices(ui), /already exists/);
      if (action === 'change identity') ui.edit('#staff-add-email', 'replacement@example.org');
      if (action === 'Cancel') ui.get('#staff-add-cancel').click();
      if (action === 'retry') {
        submit.click();
        await until(() => writes === 2, 'Retry pending');
        assert.doesNotMatch(ui.get('#settings-staff').textContent, /already exists/);
        retry.resolve(response(400, { code: 'invalid_staff_user', message: 'Invalid staff access values' }));
        await until(() => !form.inert, 'Retry rejected');
        assert.match(visibleStaffNotices(ui), /Invalid staff access values/);
      }
      assert.doesNotMatch(visibleStaffNotices(ui), /already exists/);
      assert.match(visibleStaffNotices(ui), /Conflict check unavailable/);
      assert.equal(writes, action === 'retry' ? 2 : 1);
      assert.equal(reads, 2);
    }));
}

for (const outcome of ['committed', 'uncertain']) {
  test('Staff Access acceptance protects a competing invalid editor through ' + outcome + ' save recovery', () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const invalid = { ...rosterAccount('v1'), active: false, userPrincipalName: null };
      let other = rosterAccount('v1', '31'), reads = 0;
      const writes = [];
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users/31')) {
          writes.push(JSON.parse(init.body));
          if (outcome === 'uncertain') return response(503, { message: 'Response lost' });
          other = { ...other, version: 'v2', displayName: 'Intentional edit' };
          return response(200, { user: other, cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
        }
        if (!pathname.endsWith('/users')) return;
        if (++reads === 2) return response(503, { message: 'Roster unavailable' });
        if (reads === 3) return response(200, { users: [other, { ...invalid, version: '' }] });
        return response(200, { users: [invalid, other] });
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('[data-staff-id="31"]'), 'Both accounts ready');
      ui.get('#staff-show-inactive').click();
      const row = id => '[data-staff-id="' + id + '"]';
      const save = id => [...ui.get(row(id)).querySelectorAll('button')].find(button => button.textContent === 'Save changes');
      for (const id of ['30', '31']) {
        ui.get(row(id) + ' .settings-staff-summary').click();
        ui.edit(row(id) + ' input[type="text"]', id === '30' ? 'Keep editing' : 'Intentional edit');
      }
      const email = ui.get(row('30') + ' input[type="email"]'), reload = ui.get('#settings-refresh');
      save('30').click();
      assert.match(staffDescription(email), /Email address is required/);
      save('31').click();
      const form = ui.get('#settings-form');
      await until(() => writes.length === 1 && !form.hasAttribute('aria-busy') && !reload.disabled && form.inert, 'Recovery required');
      assert.equal(reads, outcome === 'committed' ? 2 : 1);
      for (const count of [2, 3, 4]) {
        if (reads < count) reload.click();
        await until(() => reads === count && !ui.get('#staff-refresh').disabled && !reload.disabled, 'Roster review ' + count);
        assert.equal(form.inert, count < 4);
        assert.equal(save('30').disabled, count < 4);
        const accessible = visibleStaffNotices(ui, '#settings-view');
        if (count < 4) {
          assert.match(accessible, outcome === 'committed' ? /saved|committed/i : /uncertain/i);
          assert.match(accessible, count === 2 ? /Roster unavailable/ : /incomplete/i);
          assert.match(accessible, /reload|refresh/i);
        }
        if (count > 2) assert.doesNotMatch(accessible, /Roster unavailable/);
        if (count === 4) assert.doesNotMatch(accessible, /incomplete|uncertain/i);
        assert.equal(ui.get(row('30') + ' input[type="text"]').value, 'Keep editing');
        assert.match(staffDescription(email), /Email address is required/);
        assert.doesNotMatch(ui.get(row('30')).textContent, /changed elsewhere|no longer in the current roster/);
        if (count === 3) assert.match(ui.get('#staff-access-status').textContent, /incomplete/);
      }
      assert.deepEqual(writes.map(body => [body.displayName, body.version]), [['Intentional edit', 'v1']]);
      assert.equal(ui.calls.filter(call => call.init.method === 'PUT').length, 1);
    }));
}

const retainedStaffCases = [
  ['unchanged', '30'], ['changed', '30'], ['absent', '30'], ['changed', '32'], ['absent', '32']
];
for (const outcome of ['successful', 'uncertain']) for (const [account, invalidId] of retainedStaffCases) {
  test('Staff Access acceptance after ' + outcome + ' Save with account 30 ' + account + ' and invalid account ' + invalidId, () =>
    fixture('?stage=settings&settingsScope=2', async ui => {
      const users = ['30', '31', '32'].map(id => rosterAccount('v1', id));
      const saved = { ...rosterAccount('v2', '31'), displayName: 'Intentional edit' };
      const updated = rosterAccount('v2', '30');
      const roster = [saved, users[2]];
      if (account !== 'absent') roster.push(account === 'changed' ? updated : users[0]);
      let reads = 0;
      ui.setApi(({ url }) => {
        if (url === '/api/asap/staff/users?orgId=2') {
          return response(200, { users: ++reads === 1 ? users : roster });
        }
        if (url === '/api/asap/staff/users/30') return response(409, { code: 'identity_already_exists' });
        if (url === '/api/asap/staff/users/31') {
          if (outcome === 'uncertain') return response(503, { message: 'Response lost' });
          return response(200, { user: saved, cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
        }
      });
      const row = id => '[data-staff-id="' + id + '"]';
      const button = (id, label) => [...ui.get(row(id)).querySelectorAll('button')].find(item => item.textContent === label);
      const writes = () => ui.calls.filter(call => postedCommand(call) || ['PUT', 'DELETE'].includes(call.init.method));
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(row('32')), 'Library 2 roster loaded');
      for (const { id } of users) ui.get(row(id) + ' .settings-staff-summary').click();
      ui.edit(row('30') + ' input[type="text"]', 'Retained name');
      ui.edit(row('31') + ' input[type="text"]', 'Intentional edit');
      const field = row(invalidId) + ' input[type="email"]', email = ui.get(field);
      const help = email.getAttribute('aria-describedby'), panel = ui.get('#settings-staff');
      ui.edit(field, '');
      button(invalidId, 'Save changes').click();
      assert.equal(document.activeElement, email);
      const description = 'Used for sign-in and notifications. Email address is required.';
      assert.equal(staffDescription(email), description);
      assert.equal(writes().length, 0);
      button('31', 'Save changes').click();
      const form = ui.get('#settings-form'), status = ui.get('#staff-access-status'), reload = ui.get('#settings-refresh');
      assert.ok(form.inert && form.hasAttribute('aria-busy'));
      assert.equal(staffDescription(email), description);
      if (outcome === 'uncertain') {
        await until(() => form.inert && !form.hasAttribute('aria-busy') && !reload.disabled, 'Awaiting review');
        assert.match(status.textContent, /uncertain.*503/);
        assert.equal(staffDescription(email), description);
        assert.equal(reads, 1);
        reload.click();
      }
      await until(() => reads === 2 && !form.inert && !ui.get('#staff-refresh').disabled, 'Roster accepted');
      if (outcome === 'successful') assert.match(status.textContent, /Staff changes saved/);
      else assert.doesNotMatch(panel.textContent, /uncertain/i);
      assert.equal(ui.get(row('30') + ' input[type="text"]').value, 'Retained name');
      const retained = ui.get(row('30')), save = button('30', 'Save changes'), cancel = button('30', 'Cancel');
      if (account === 'absent') {
        assert.match(retained.textContent, /no longer in the current roster\. Your draft is retained\. Cancel to discard this draft\./);
      } else if (account === 'changed') {
        assert.match(retained.textContent, /Saved values changed elsewhere\. Your draft is retained\. Cancel to load the saved values/);
      } else {
        assert.doesNotMatch(retained.textContent, /changed elsewhere|no longer in the current roster/);
      }
      assert.equal(save.matches(':disabled'), account !== 'unchanged');
      assert.ok(cancel.matches(':enabled'));
      assert.equal(ui.get(field).value, '');
      if (invalidId === '30' && account !== 'unchanged') {
        assert.doesNotMatch(panel.textContent, /Email address is required/);
        assert.equal(email.getAttribute('aria-describedby'), help);
        assert.equal(staffDescription(email), 'Used for sign-in and notifications.');
      } else {
        assert.match(panel.textContent, /Email address is required/);
        assert.equal(staffDescription(email), description);
        assert.ok(button(invalidId, 'Save changes').matches(':enabled'));
      }
      if (account !== 'unchanged') {
        ui.edit(row('30') + ' input[type="email"]', users[0].userPrincipalName);
        assert.ok(save.matches(':disabled'), 'Correcting Email cannot resolve a roster conflict');
        ui.edit(row('30') + ' input[type="text"]', users[0].displayName);
        assert.ok(retained.querySelector('.settings-staff-unsaved').hidden, 'The original baseline still owns the draft');
        assert.doesNotMatch(retained.textContent, /draft is retained|discard this draft/i);
        assert.match(retained.textContent, /Cancel/);
        assert.ok(save.matches(':disabled') && cancel.matches(':enabled'));
        cancel.click();
        if (account === 'absent') assert.equal(ui.get(row('30')), null);
        else {
          assert.equal(ui.get(row('30') + ' input[type="text"]').value, updated.displayName);
          assert.doesNotMatch(retained.textContent, /changed elsewhere/);
        }
        if (invalidId === '32') assert.equal(staffDescription(email), description);
      }
      assert.deepEqual(writes().map(({ url, init }) => [init.method, url, JSON.parse(init.body).version]),
        [['PUT', '/api/asap/staff/users/31', 'v1']]);
      if (invalidId === '30' && account !== 'absent') {
        ui.edit(field, 'fresh@example.org');
        assert.ok(save.matches(':enabled'));
        save.click();
        await until(() => writes().length === 2 && !form.inert, 'Explicit Save of account 30');
        const { url, init } = writes()[1];
        assert.deepEqual([init.method, url, JSON.parse(init.body).version],
          ['PUT', '/api/asap/staff/users/30', account === 'changed' ? 'v2' : 'v1']);
      }
    }));
}

test('Staff Access review retains applicable validation on an unchanged inactive account', () =>
  fixture('?stage=settings&settingsScope=3', async ui => {
    const inactive = { ...rosterAccount('v1'), active: false, userPrincipalName: null, organizationId: 3 };
    const responses = [];
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users')) return new Promise(resolve => responses.push(resolve));
    });
    const refresh = ui.get('#staff-refresh'), status = ui.get('#staff-access-status');
    const accept = async user => {
      await until(() => responses.length === 1, 'Pending roster');
      responses.shift()(response(200, { users: [user] }));
      await until(() => !refresh.disabled, 'Accepted roster');
    };
    ui.get('#settings-nav-staff').click();
    await accept(inactive);
    ui.get('#staff-show-inactive').click();
    ui.get('.settings-staff-summary').click();
    const email = ui.get('.settings-staff-row input[type="email"]');
    const save = [...ui.get('.settings-staff-row').querySelectorAll('button')].find(item => item.textContent === 'Save changes');
    save.click();
    assert.equal(document.activeElement, email);
    refresh.click();
    await until(() => responses.length === 1, 'Delayed read');
    assert.equal(actionable(save), false);
    responses.shift()(response(503, { message: 'Roster unavailable' }));
    await until(() => !refresh.disabled, 'Failed read');
    assert.match(status.textContent, /Roster unavailable/);
    assert.ok(email.getAttribute('aria-describedby').split(/\s+/).some(id => ui.get('#' + id).textContent.includes('Email address is required.')));
    refresh.click();
    await accept(inactive);
    assert.equal(status.textContent, 'Email address is required.');
    for (const user of [inactive, { ...inactive, version: 'v2', userPrincipalName: 'current@example.org' }]) {
      refresh.click();
      await until(() => refresh.disabled, 'Refreshing');
      save.click();
      assert.ok(document.activeElement === ui.get('#settings-cancel-loading'));
      assert.equal(status.textContent, 'Email address is required.');
      await accept(user);
      assert.equal(email.value, user.userPrincipalName || '');
      assert.equal(status.textContent, user.userPrincipalName ? '' : 'Email address is required.');
    }
    assert.equal(ui.calls.some(call => call.init.method === 'PUT'), false);
  }));

for (const recovery of ['direct', 'retry', 'blocked navigation', 'blocked scope', 'superseded']) {
  test('Settings ownership retires staff uncertainty with competing edits: ' + recovery, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const users = ['30', '31'].map(id => ({ id, role: 'staff', organizationId: 2, active: true,
        userPrincipalName: id + '@example.org', notificationEmail: null, displayName: 'Name ' + id, version: 'v1' }));
      const pending = [], obsolete = Promise.withResolvers();
      let scopeSignal, writes = 0, rosterReads = 0;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings') && !scopeSignal) { scopeSignal = init.signal; return obsolete.promise; }
        if (pathname.endsWith('/users/30') && init.method === 'PUT') {
          writes++;
          return response(503, { message: 'Response lost' });
        }
        if (pathname.endsWith('/users')) {
          if (++rosterReads === 1) return response(200, { users });
          return new Promise(resolve => pending.push(resolve));
        }
      });
      const row = id => '[data-staff-id="' + id + '"]';
      const name = id => row(id) + ' input[type="text"]';
      const form = ui.get('#settings-form'), header = ui.get('#settings-message');
      const status = ui.get('#app-status'), roster = ui.get('#staff-access-status');
      const reload = ui.get('#settings-refresh');
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get(row('31')), 'Two accounts');
      selectSettingsScope(ui, '2');
      await until(() => scopeSignal, 'Preparing another roster scope');
      for (const { id } of users) {
        ui.get(row(id) + ' .settings-staff-summary').click();
        ui.edit(name(id), 'Draft ' + id);
      }
      const button = [...ui.get(row('30')).querySelectorAll('button')].find(item => item.textContent === 'Save changes');
      button.click();
      await until(() => /uncertain.*503/.test(header.textContent), 'Uncertain staff Save');
      assert.equal(status.textContent, header.textContent);
      assert.equal(roster.textContent, header.textContent);
      assert.equal(form.inert, true);
      if (recovery === 'blocked navigation') {
        ui.get('[data-view="queue"]').click();
        await until(() => /uncertain staff change.*before navigating away/.test(status.textContent), 'Departure blocked');
      }
      if (recovery === 'blocked scope') {
        selectSettingsScope(ui, '3');
        assert.match(header.textContent, /uncertain staff change.*before switching scope/);
      }
      reload.click();
      await until(() => pending.length === 1, 'Roster pending');
      assertCheckingStaff(ui);
      const retry = recovery === 'retry', superseded = recovery === 'superseded';
      if (superseded) {
        assert.equal(actionable(reload), false);
        reload.dispatchEvent(new ui.dom.window.MouseEvent('click', { bubbles: true }));
        await settle();
        assert.equal(rosterReads, 2);
        available(ui.get('#settings-cancel-loading')).click();
        assert.equal(form.inert, true);
        assert.match(ui.get('#staff-verification-status').textContent, /uncertain.*reload/i);
        for (const { id } of users) assert.equal(ui.get(name(id)).value, 'Draft ' + id);
      }
      if (retry) {
        pending[0](response(503, { message: 'Roster unavailable' }));
        await until(() => /Roster unavailable/.test(roster.textContent), 'Roster failed');
      }
      if (retry || superseded) {
        available(reload).click();
        await until(() => pending.length === 2, 'Replacement pending');
      }
      assert.match(ui.get('#staff-verification-status').textContent, /uncertain/);
      assertCheckingStaff(ui);
      assert.equal(form.inert, true);
      pending.at(-1)(response(200, { users }));
      await until(() => !form.inert, 'Authoritative roster accepted');
      if (superseded) pending[0](response(503, { message: 'Stale roster failure' }));
      obsolete.resolve(response(200, settingsSnapshot('2')));
      await settle();
      assert.equal(header.textContent, '');
      assert.equal(header.className, 'settings-message');
      assert.equal(status.textContent, '');
      assert.equal(roster.textContent, '');
      assert.equal(ui.get('#staff-verification-status').textContent, '');
      assert.equal(scopeSignal.aborted, true);
      assert.equal(ui.get('#settings-scope').value, 'system');
      assert.equal(button.disabled, false);
      for (const { id } of users) assert.equal(ui.get(name(id)).value, 'Draft ' + id);
      assert.equal(ui.calls.filter(call => call.url.includes('/settings?')).length, 2);
      assert.equal(rosterReads, retry || superseded ? 3 : 2);
      assert.equal(writes, 1);
      assert.equal(ui.confirms.length, 0);
    }));
}


test('Settings ownership retires pending Reload, scope and departure guidance after staff Save', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    let user = { id: '30', displayName: 'Original', userPrincipalName: 'staff@example.org',
      notificationEmail: 'staff@example.org', role: 'staff', organizationId: 2, active: true, version: 'v1' };
    const save = Promise.withResolvers();
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/users/30') && init.method === 'PUT') return save.promise;
      if (pathname.endsWith('/users')) return response(200, { users: [user] });
    });
    ui.get('#settings-nav-staff').click();
    await until(() => ui.get('.settings-staff-row'), 'Initial roster');
    ui.get('.settings-staff-summary').click();
    ui.edit('.settings-staff-row input[type="text"]', 'Updated');
    [...ui.get('.settings-staff-row').querySelectorAll('button')].find(item => item.textContent === 'Save changes').click();
    await until(() => ui.calls.some(call => call.init.method === 'PUT'), 'Pending staff Save');
    const header = ui.get('#settings-message'), status = ui.get('#app-status');
    ui.get('#settings-refresh').click();
    assert.match(header.textContent, /before reloading/);
    selectSettingsScope(ui, '2');
    assert.match(header.textContent, /before switching scope/);
    ui.get('[data-view="queue"]').click();
    await until(() => /before navigating away/.test(status.textContent), 'Pending departure');
    user = { ...user, displayName: 'Updated', version: 'v2' };
    save.resolve(response(200, { user, cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } }));
    await until(() => !ui.get('#settings-form').inert, 'Committed and reviewed');
    assert.match(ui.get('#staff-access-status').textContent, /Staff changes saved/);
    assert.equal(ui.calls.filter(call => call.init.method === 'PUT').length, 1);
    assertSettingsRecoveryRetired(ui);
  }));


for (const navigation of ['Settings tab', 'category history']) {
  test('Settings ownership keeps an uncertain sole staff draft on ' + navigation, () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const user = { id: '30', displayName: 'Original', userPrincipalName: 'staff@example.org',
        notificationEmail: null, role: 'staff', organizationId: 2, active: true, version: 'v1' };
      let reads = 0;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/users/30') && init.method === 'PUT') return response(503, {});
        if (pathname.endsWith('/users')) { reads++; return response(200, { users: [user] }); }
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-row'), 'Initial account');
      ui.get('.settings-staff-summary').click();
      const name = '.settings-staff-row input[type="text"]';
      ui.edit(name, 'Unconfirmed');
      [...ui.get('.settings-staff-row').querySelectorAll('button')].find(item => item.textContent === 'Save changes').click();
      const header = ui.get('#settings-message');
      await until(() => /uncertain/.test(header.textContent), 'Uncertain staff edit');
      if (navigation === 'Settings tab') {
        ui.get('#settings-view-tab').click();
        await settle();
      } else {
        await ui.back();
        assert.equal(ui.get('#settings-patron').hidden, false);
        await ui.forward();
        assert.equal(ui.get('#settings-staff').hidden, false);
      }
      assert.equal(ui.get(name).value, 'Unconfirmed');
      assert.equal(ui.confirms.length, 0);
      ui.get('#settings-refresh').click();
      await until(() => ui.confirms.length === 1, 'Canceled explicit recovery');
      assert.equal(ui.get(name).value, 'Unconfirmed');
      assert.equal(reads, 1);
      assert.match(header.textContent, /uncertain/);
      assert.equal(ui.get('#settings-form').inert, true);
      ui.allowDiscard();
      ui.get('#settings-refresh').click();
      await until(() => !ui.get('#settings-form').inert, 'Authorized recovery');
      assert.equal(ui.get(name).value, 'Original');
      assert.equal(reads, 2);
      assert.equal(ui.calls.filter(call => call.init.method === 'PUT').length, 1);
      assertSettingsRecoveryRetired(ui);
    }));
}


for (const destination of ['new scope', 'same-scope return']) {
  test('Settings ownership requires session and roster review of a committed staff change on ' + destination, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      let committed = false, available = false, sessions = 0;
      const reads = [];
      ui.setApi(({ pathname, parsed, init }) => {
        if (committed && pathname.endsWith('/session') && ++sessions === 1) return response(503, {});
        if (pathname.endsWith('/users')) {
          reads.push(parsed.searchParams.get('orgId'));
          if (committed && !available) return response(503, { message: 'Roster unavailable' });
          return response(200, { users: parsed.searchParams.has('orgId') ? [] :
            [{ notificationEmail: null, ...ui.readStaff(), userPrincipalName: 'admin@example.org', active: true }] });
        }
        if (pathname.endsWith('/users/20') && init.method === 'PUT') {
          committed = true;
          ui.setStaff({ displayName: 'Updated', version: 'actor-v2', notificationEmail: 'admin@example.org' });
          return response(200, { user: { ...ui.readStaff(), userPrincipalName: 'admin@example.org', active: true },
            cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
        }
      });
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-row'), 'Current account');
      ui.get('.settings-staff-summary').click();
      ui.edit('.settings-staff-row input[type="text"]', 'Updated');
      [...ui.get('.settings-staff-row').querySelectorAll('button')].find(item => item.textContent === 'Save changes').click();
      const form = ui.get('#settings-form'), status = ui.get('#staff-access-status');
      await until(() => /could not be refreshed/.test(status.textContent), 'Committed, session unavailable');
      assert.equal(form.inert, true);
      assert.deepEqual(reads, [null]);
      assert.match(visibleStaffNotices(ui, '#settings-view'), /current staff|session/i);
      const library = destination === 'new scope';
      if (library) selectSettingsScope(ui, '2');
      else {
        ui.get('[data-view="queue"]').click();
        await until(() => !ui.get('#queue-view').hidden, 'Left after confirmed staff commit');
        ui.get('#settings-view-tab').click();
      }
      await until(() => status.textContent === 'Roster unavailable', 'Replacement roster failed');
      assert.match(visibleStaffNotices(ui, '#settings-view'), /Roster unavailable/);
      assert.equal(ui.get('#settings-scope').value, library ? '2' : 'system');
      assert.equal(form.inert, true);
      assert.equal(ui.get('#settings-save-title').textContent, 'Saved; reload needed');
      assert.equal(ui.get('#staff-identity').textContent, 'Updated');
      assert.deepEqual(reads, [null, library ? '2' : null]);
      available = true;
      ui.get('#settings-refresh').click();
      await until(() => !form.inert, 'Current staff and roster verified');
      assert.equal(status.textContent, '');
      assert.equal(reads.length, 3);
      assert.equal(ui.calls.filter(call => call.init.method === 'PUT').length, 1);
      assertSettingsRecoveryRetired(ui);
    }, { staff: { authenticationEmail: 'admin@example.org' } }));
}


for (const failure of ['settings', 'missing roster', 'missing row version']) {
  test('Settings ownership requires authoritative staff recovery after ' + failure, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const users = [{ id: '30', displayName: 'Name', userPrincipalName: 'staff@example.org', role: 'staff',
        notificationEmail: null, organizationId: 2, active: true, version: 'v1' }];
      let reads = 0, configurationFailed = false;
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings') && failure === 'settings' && reads === 1 && !configurationFailed) {
          configurationFailed = true;
          return response(503, { message: 'Configuration unavailable' });
        }
        if (pathname.endsWith('/users/30') && init.method === 'PUT') return response(503, {});
        if (pathname.endsWith('/users')) {
          if (++reads === 2 && failure === 'missing roster') return response(200, {});
          if (reads === 2 && failure === 'missing row version') return response(200, { users: [{ ...users[0], version: '' }] });
          return response(200, { users });
        }
      });
      const form = ui.get('#settings-form'), header = ui.get('#settings-message');
      ui.get('#settings-nav-staff').click();
      await until(() => ui.get('.settings-staff-row'), 'Initial roster');
      ui.get('.settings-staff-summary').click();
      ui.edit('.settings-staff-row input[type="text"]', 'Submitted name');
      [...ui.get('.settings-staff-row').querySelectorAll('button')].find(item => item.textContent === 'Save changes').click();
      await until(() => /uncertain/.test(header.textContent), 'Unknown outcome');
      ui.allowDiscard();
      const retry = available(ui.get('#settings-refresh'));
      assert.equal(actionable(ui.get('#staff-refresh')), false);
      if (failure === 'settings') {
        ui.get('#settings-refresh').click();
        await until(() => /Configuration unavailable/.test(ui.get('#settings-save-detail').textContent), 'Settings failed');
      } else {
        retry.click();
        await until(() => reads === 2 && !retry.disabled, 'Incomplete roster');
        assert.match(ui.get('#staff-access-status').textContent, /incomplete/);
        assert.match(ui.get('#staff-verification-status').textContent, /Reload settings/);
      }
      assert.equal(form.inert, true);
      assert.equal(ui.get('.settings-staff-row input[type="text"]').value, 'Submitted name');
      ui.denyDiscard();
      ui.get('#settings-refresh').click();
      await until(() => ui.confirms.length === 2, 'Submitted draft still requires consent');
      ui.allowDiscard();
      assert.equal(ui.get('.settings-staff-row input[type="text"]').value, 'Submitted name');
      retry.click();
      await until(() => !form.inert, 'Roster accepted');
      assert.doesNotMatch(header.textContent + ui.get('#app-status').textContent, /uncertain/);
      assert.equal(ui.get('#staff-access-status').textContent, '');
      assert.equal(ui.get('.settings-staff-row input[type="text"]').value, 'Name');
      assert.equal(ui.calls.filter(call => call.init.method === 'PUT').length, 1);
      assert.equal(ui.get('#settings-save-detail').textContent, '');
    }));
}

function assertSettingsRecoveryRetired(ui) {
  assert.equal(ui.get('.settings-save-bar').hidden, true);
  assert.equal(ui.get('#settings-save-detail').textContent, '');
  assert.equal(ui.get('#settings-message').textContent, '');
  assert.equal(ui.get('#settings-message').className, 'settings-message');
  assert.equal(ui.get('#app-status').textContent, '');
}

for (const scope of ['system', '2']) {
  test(`Settings reentry reads one snapshot per visit and still rejects a subsequent conflict in ${scope}`, () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
      const reads = [], saves = [];
      const latest = settingsSnapshot(scope);
      ui.setApi(({ pathname, parsed, init }) => {
        if (!pathname.endsWith('/settings')) return;
        if (init.method === 'POST') {
          const payload = JSON.parse(init.body);
          saves.push([payload.orgId, payload.version]);
          return response(409, { code: 'stale_version' });
        }
        reads.push(parsed.searchParams.get('orgId'));
        return response(200, latest);
      });
      const note = ui.get('#patron-login-note');
      const version = ui.get('#settings-version');
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Clean departure');
      latest.version = 'edited-elsewhere';
      latest.stored.configuredSystem.patron.loginNote = latest.ui_text.loginNote = 'External edit';
      ui.get('[data-view="settings"]').click();
      await until(() => !ui.get('#settings-view').hidden, 'Ordinary return');
      assert.equal(note.value, 'External edit');
      assert.equal(version.value, latest.version);
      ui.get('#settings-nav-workflow').click();
      await ui.back();
      assert.equal(ui.get('#settings-patron').hidden, false);
      await ui.forward();
      assert.equal(ui.get('#settings-workflow').hidden, false);
      ui.get('#settings-nav-patron').click();
      assert.deepEqual(reads, [scope]);
      ui.edit('#patron-login-note', 'My edit');
      latest.version = 'changed-again';
      ui.get('#settings-save').click();
      await until(() => ui.get('#settings-save-title').textContent === 'Conflict; edits retained', 'Legitimate conflict');
      assert.deepEqual(saves, [[scope, 'edited-elsewhere']]);
      ui.get('[data-view="queue"]').click();
      await settle();
      assert.equal(note.value, 'My edit');
      assert.equal(version.value, 'edited-elsewhere');
      assert.match(ui.get('#settings-message').textContent, /edits are retained/);
      ui.allowDiscard();
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Confirmed departure');
      assert.equal(note.value, 'External edit');
      await ui.back();
      assert.equal(version.value, 'changed-again');
      assertSettingsRecoveryRetired(ui);
      await ui.forward();
      latest.version = 'another-visit';
      ui.get('[data-view="settings"]').click();
      await until(() => !ui.get('#settings-view').hidden, 'Repeated return');
      assert.equal(version.value, 'another-visit');
      assert.deepEqual(reads, [scope, scope, scope]);
      assert.equal(saves.length, 1);
    }));

  test(`Settings reentry retires a failed clean Reload only on acceptance in ${scope}`, () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
      const error = 'Reload unavailable';
      const pending = [];
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/settings')) return new Promise(resolve => pending.push(resolve));
      });
      const header = ui.get('#settings-message');
      ui.get('#settings-refresh').click();
      await until(() => pending.length === 1, 'Clean Reload');
      pending[0](response(503, { message: error }));
      await until(() => header.textContent === error, 'Failed Reload announced');
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Left Settings');
      ui.get('[data-view="settings"]').click();
      await until(() => pending.length === 2, 'Replacement pending');
      assert.equal(header.textContent, error);
      pending[1](response(200, { ...settingsSnapshot(scope), version: 'current' }));
      await until(() => !ui.get('#settings-view').hidden, 'Replacement accepted');
      assert.equal(ui.get('#settings-version').value, 'current');
      assertSettingsRecoveryRetired(ui);
      ui.edit('#patron-login-note', 'New draft');
      assert.equal(ui.get('#settings-save-detail').textContent, '');
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }));
}

async function interruptSettingsRead(ui, scope, action) {
  const pending = Promise.withResolvers();
  const latest = settingsSnapshot(scope);
  latest.version = 'settings-v2';
  const patron = scope === 'system' ? latest.stored.configuredSystem.patron : latest.stored.libraryOverride.patron;
  patron.loginNote = latest.ui_text.loginNote = 'Saved by a second admin';
  const refresh = ui.get('#settings-refresh');
  ui.setApi(({ pathname }) => {
    if (pathname.endsWith('/settings')) return pending.promise;
  });
  ui.allowDiscard();
  if (action === 'discard') ui.edit('#patron-login-note', 'First draft');
  ui.get('#settings-' + action).click();
  await until(() => refresh.disabled, 'Settings read started');
  ui.edit('#patron-login-note', 'Edited during the read');
  pending.resolve(response(200, latest));
  await until(() => !refresh.disabled, 'Settings read settled');
  assert.equal(ui.get('#patron-login-note').value, 'Edited during the read');
  assert.equal(ui.get('#settings-version').value, 'settings-v1');
  assert.equal(ui.get('#settings-save').disabled, false, 'the accepted catalog still permits Save');
  return latest;
}

for (const scope of ['system', '2']) {
  for (const action of ['refresh', 'discard']) {
    test(`Settings reentry after editing during ${action} in ${scope}`, () =>
      fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
        const latest = await interruptSettingsRead(ui, scope, action);
        const versions = [];
        let reads = 0;
        ui.setApi(({ pathname, init }) => {
          if (!pathname.endsWith('/settings')) return;
          if (init.method !== 'POST') {
            reads++;
            return response(200, latest);
          }
          const payload = JSON.parse(init.body);
          versions.push(payload.version);
          if (payload.version !== latest.version) return response(409, { code: 'stale_version' });
          const patron = scope === 'system' ? latest.stored.configuredSystem.patron : latest.stored.libraryOverride.patron;
          patron.loginNote = latest.ui_text.loginNote = payload.patron.loginNote;
          latest.version = 'settings-v3';
          return response(200, { code: 'saved', data: { orgId: scope, version: latest.version } });
        });

        ui.denyDiscard();
        ui.get('[data-view="queue"]').click();
        await settle();
        assert.equal(ui.get('#settings-view').hidden, false);
        assert.equal(ui.get('#patron-login-note').value, 'Edited during the read');
        assert.match(ui.get('#settings-message').textContent, /edits changed during reload/);
        assert.equal(ui.get('#settings-save').disabled, false);
        assert.equal(reads, 0);
        ui.allowDiscard();
        ui.get('[data-view="queue"]').click();
        await until(() => !ui.get('#queue-view').hidden, 'Departure accepted');
        assert.equal(ui.get('#patron-login-note').value, 'Saved login note');
        ui.get('[data-view="settings"]').click();
        await until(() => !ui.get('#settings-view').hidden && !ui.get('#settings-refresh').disabled, 'Settings reentered');
        assert.equal(reads, 1, 'reentry reads current Settings once');
        assert.equal(ui.get('#settings-version').value, 'settings-v2');
        assert.equal(ui.get('#patron-login-note').value, 'Saved by a second admin');
        assertSettingsRecoveryRetired(ui);
        ui.edit('#patron-login-note', 'A new edit');
        ui.get('#settings-save').click();
        await until(() => versions.length && !ui.get('#settings-form').inert, 'Next Save settled');
        assert.deepEqual(versions, ['settings-v2']);
        assert.equal(ui.get('#settings-version').value, 'settings-v3');
      }));
  }
}

test('Settings reentry retires a canceled Discard after fresh departure consent', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    const pending = Promise.withResolvers();
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/settings')) return;
      if (++reads === 1) return pending.promise;
      return response(200, { ...settingsSnapshot('2'), version: 'settings-v2' });
    });
    ui.allowDiscard();
    ui.edit('#patron-login-note', 'First edit');
    available(ui.get('#settings-discard')).click();
    await until(() => reads, 'Pending Discard');
    available(ui.get('#settings-cancel-loading')).click();
    assert.match(ui.get('#settings-message').textContent, /loading canceled/i);
    assert.equal(ui.get('#patron-login-note').value, 'First edit');
    ui.edit('#patron-login-note', 'Protected edit');
    ui.denyDiscard();
    ui.get('[data-view="queue"]').click();
    await settle();
    assert.equal(ui.get('#patron-login-note').value, 'Protected edit');
    ui.allowDiscard();
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'Confirmed departure');
    ui.get('#settings-view-tab').click();
    await until(() => ui.get('#settings-version').value === 'settings-v2', 'Accepted fresh version');
    pending.resolve(response(200, settingsSnapshot('2')));
    await settle();
    assert.equal(ui.confirms.length, 3);
    assert.equal(reads, 2);
    assert.equal(ui.get('#settings-version').value, 'settings-v2');
    assert.equal(ui.get('#patron-login-note').value, 'Saved login note');
    assert.equal(ui.get('#settings-message').textContent, '');
    assert.equal(ui.get('#app-status').textContent, '');
    assert.deepEqual(submittedChanges(ui), []);
  }));

test('Settings reentry restores open staff editors only for refreshed rows in the same scope', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    let loads = 0;
    ui.setApi(({ pathname, init }) => {
      if (!pathname.endsWith('/users') || init.method !== 'GET') return;
      loads++;
      const user = { id: '30', role: 'staff', organizationId: 2, active: true,
        userPrincipalName: 'staff@example.org', notificationEmail: null, displayName: 'Name ' + loads, version: 'v' + loads };
      return response(200, { users: [user] });
    });
    const display = () => ui.get('.settings-staff-row input[aria-label^="Display name"]');
    const summary = () => ui.get('.settings-staff-summary');
    ui.get('#settings-nav-staff').click();
    await until(() => display()?.value === 'Name 1', 'initial roster');
    summary().click();
    ui.edit('.settings-staff-row input[aria-label^="Display name"]', 'Discard this');
    ui.allowDiscard();
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'confirmed departure');
    ui.get('#settings-view-tab').click();
    await until(() => display()?.value === 'Name 2', 'fresh roster replaces discarded values');
    assert.equal(summary().getAttribute('aria-expanded'), 'true');
    assert.equal(ui.get('.settings-staff-editor').disabled, false);
    assert.equal(ui.get('.settings-save-bar').hidden, true);
    ui.get('#settings-scope').value = '2';
    ui.get('#settings-scope').dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
    await until(() => display()?.value === 'Name 3', 'same user in another scope');
    assert.equal(summary().getAttribute('aria-expanded'), 'false');
    assert.equal(ui.get('.settings-staff-editor').hidden, true);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }));

test('Settings reentry treats the numeric System link as the same scope across category history', () =>
  fixture('?stage=settings&settingsScope=1#settings-patron', async ui => {
    assert.equal(ui.get('#settings-view').hidden, false);
    assert.equal(ui.get('#settings-scope').value, 'system');
    ui.edit('#patron-login-note', 'Keep this draft');
    ui.get('#settings-nav-workflow').click();
    await ui.back();
    assert.equal(ui.get('#settings-patron').hidden, false);
    await ui.forward();
    assert.equal(ui.get('#settings-workflow').hidden, false);
    assert.equal(ui.get('#patron-login-note').value, 'Keep this draft');
    assert.equal(ui.confirms.length, 0);
    assert.equal(ui.calls.filter(call => call.url.includes('/settings?')).length, 1);
  }));

for (const result of ['interrupted', 'failed']) {
  test(`Settings reentry after a conflict when the diagnostic preload is ${result}`, () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const read = Promise.withResolvers();
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/settings')) return;
        return init.method === 'POST' ? response(409, { code: 'stale_version' }) : read.promise;
      });
      const header = ui.get('#settings-message');
      ui.allowDiscard();
      ui.edit('#patron-login-note', 'My edit');
      ui.get('#settings-save').click();
      await until(() => /edits are retained/.test(header.textContent), 'Conflict');
      ui.get('#settings-nav-polaris').click();
      ui.get('#btn-test-polaris').click();
      await until(() => ui.get('#settings-refresh').disabled, 'Diagnostic reads saved Settings first');
      if (result === 'interrupted') ui.edit('#patron-login-note', 'Newer edit');
      read.resolve(result === 'failed' ? response(503, { message: 'Read unavailable' })
        : response(200, settingsSnapshot('system')));
      await until(() => /could not start/.test(ui.get('#polaris-test-result').textContent), 'Diagnostic stopped');
      assert.match(header.textContent, /edits are retained/);
      ui.edit('#patron-login-note', 'Saved login note');
      assert.doesNotMatch(header.textContent + ui.get('#app-status').textContent, /retained/);
      assert.match(ui.get('#settings-save-title').textContent, /Conflict/);
      ui.setApi(null);
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Departure after reversion');
      ui.get('[data-view="settings"]').click();
      await until(() => !ui.get('#settings-view').hidden, 'Authoritative return');
      assertSettingsRecoveryRetired(ui);
      assert.equal(ui.calls.filter(postedCommand).length, 1, 'Only the conflicted Save was submitted');
    }));
}

test('Settings reentry recovery preserves a newer failed scope announcement when Discard succeeds', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const read = Promise.withResolvers();
    const error = 'Library B unavailable';
    ui.setApi(({ pathname, parsed }) => {
      if (!pathname.endsWith('/settings')) return;
      return parsed.searchParams.get('orgId') === '3' ? response(503, { message: error }) : read.promise;
    });
    ui.allowDiscard();
    ui.edit('#patron-login-note', 'My edit');
    ui.get('#settings-discard').click();
    await until(() => ui.get('#settings-refresh').disabled, 'Discard pending');
    ui.edit('#patron-login-note', 'Saved login note');
    const scope = ui.get('#settings-scope');
    scope.value = '3';
    scope.dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => ui.get('#app-status').textContent === error, 'Scope failure announced');
    assert.equal(ui.get('#settings-save-detail').textContent, 'Discarding settings changes...');
    read.resolve(response(200, { ...settingsSnapshot('system'), version: 'current' }));
    await until(() => ui.get('.settings-save-bar').hidden, 'Discard settled');
    assert.equal(ui.get('#settings-version').value, 'current');
    assert.equal(ui.get('#settings-message').textContent, error);
    assert.equal(ui.get('#app-status').textContent, error);
  }));

test('Settings reentry rejects invalid snapshots and ignores a late failure after switching views', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    const incomplete = settingsSnapshot('2');
    delete incomplete.stored.formats;
    const results = [settingsSnapshot('3'), { ...settingsSnapshot('2'), version: ' ' }, incomplete];
    const late = Promise.withResolvers();
    let reads = 0;
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/settings')) return;
      reads++;
      if (reads === 1) return response(503, { message: 'Reload unavailable' });
      if (reads === 2) return late.promise;
      if (results.length) return response(200, results.shift());
      return response(200, { ...settingsSnapshot('2'), version: 'accepted' });
    });
    const settings = ui.get('[data-view="settings"]');
    const status = ui.get('#app-status');
    ui.get('#settings-refresh').click();
    await until(() => status.textContent === 'Reload unavailable', 'Clean Reload failed');
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'Left Settings');
    settings.click();
    await until(() => reads === 2, 'Return pending');
    ui.get('[data-view="profile"]').click();
    await until(() => !ui.get('#profile-view').hidden, 'Different view accepted');
    late.resolve(response(503, { message: 'Obsolete failure' }));
    await settle();
    assert.doesNotMatch(status.textContent, /Obsolete failure/);
    for (const count of [3, 4, 5]) {
      settings.click();
      const error = count === 5 ? /incomplete/ : /scope or version/;
      await until(() => reads === count && error.test(status.textContent), 'Invalid read rejected');
      assert.equal(ui.get('#profile-view').hidden, false);
      assert.equal(ui.get('#settings-scope').value, '2');
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
    }
    settings.click();
    await until(() => !ui.get('#settings-view').hidden, 'Retry succeeds');
    assert.equal(ui.get('#settings-version').value, 'accepted');
    assertSettingsRecoveryRetired(ui);
    assert.equal(reads, 6);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }));

test('Settings reentry after a discarded conflict never describes discarded edits as retained', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    let fail = true;
    ui.setApi(({ pathname, init }) => {
      if (!pathname.endsWith('/settings')) return;
      if (init.method === 'POST') return response(409, { code: 'stale_version' });
      if (fail) return response(503, { message: 'Library unavailable' });
      return response(200, { ...settingsSnapshot('2'), version: 'recovered' });
    });
    ui.edit('#patron-login-note', 'Discard this conflict');
    ui.get('#settings-save').click();
    const title = ui.get('#settings-save-title');
    const header = ui.get('#settings-message');
    await until(() => title.textContent === 'Conflict; edits retained', 'Conflict');
    ui.allowDiscard();
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'Discarded');
    assert.equal(ui.get('#patron-login-note').value, 'Saved login note');
    assert.doesNotMatch(title.textContent + header.textContent, /retained|copy any edits/i);
    ui.get('[data-view="settings"]').click();
    await until(() => header.textContent === 'Library unavailable', 'Failed return');
    assert.match(title.textContent, /Conflict/);
    assert.doesNotMatch(title.textContent, /retained/);
    assert.equal(ui.get('#settings-save').disabled, true);
    fail = false;
    ui.get('[data-view="settings"]').click();
    await until(() => !ui.get('#settings-view').hidden, 'Retry accepted');
    assertSettingsRecoveryRetired(ui);
    assert.equal(ui.calls.filter(postedCommand).length, 1);
  }));

for (const outcome of ['success', 'failure', 'new edit']) {
  test(`Settings reentry guidance follows the draft during pending Discard and after ${outcome}`, () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const read = Promise.withResolvers();
      ui.setApi(({ pathname }) => pathname.endsWith('/settings') ? read.promise : undefined);
      const detail = ui.get('#settings-save-detail');
      const header = ui.get('#settings-message');
      const reload = ui.get('#settings-refresh');
      const discard = ui.get('#settings-discard');
      ui.allowDiscard();
      ui.edit('#patron-login-note', 'First edit');
      ui.edit('#branding-alt', 'Second edit');
      discard.click();
      await until(() => reload.disabled, 'Discard pending');
      ui.edit('#branding-alt', 'System alt');
      assert.equal(discard.hidden, false);
      assert.equal(actionable(discard), false);
      discard.click();
      assert.equal(ui.confirms.length, 1, 'Pending Discard cannot start another confirmation');
      assert.equal(detail.textContent, 'Discarding settings changes...');
      ui.edit('#patron-login-note', 'Saved login note');
      assert.equal(discard.hidden, true);
      assert.equal(ui.get('#settings-save').disabled, true);
      assert.equal(reload.disabled, true);
      assert.equal(detail.textContent, 'Discarding settings changes...');
      if (outcome === 'new edit') ui.edit('#patron-login-note', 'Keep this edit');
      read.resolve(outcome === 'failure' ? response(503, { message: 'Read unavailable' })
        : response(200, { ...settingsSnapshot('system'), version: 'current' }));
      await until(() => !reload.disabled, 'Discard settled');
      assert.equal(discard.hasAttribute('aria-disabled'), false);
      if (outcome === 'new edit') {
        assert.equal(ui.get('#patron-login-note').value, 'Keep this edit');
        assert.equal(ui.get('#settings-version').value, 'settings-v1');
        assert.equal(ui.get('#settings-save').disabled, false);
        assert.match(header.textContent, /edits changed during reload/);
      } else {
        assert.doesNotMatch(header.textContent + detail.textContent, /save or discard|try discard/i);
        if (outcome === 'failure') {
          assert.match(detail.textContent, /Read unavailable.*Reload/);
        } else {
          assert.equal(ui.get('#settings-version').value, 'current');
          assert.equal(ui.get('.settings-save-bar').hidden, true);
        }
      }
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }));
}

test('Settings reentry still needs a read after a superseded request and a failed replacement', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const latest = await interruptSettingsRead(ui, 'system', 'refresh');
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'Departure accepted');
    const pending = [];
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/settings')) return new Promise(resolve => pending.push({ signal: init.signal, resolve }));
    });
    const settings = ui.get('[data-view="settings"]');
    settings.click();
    await until(() => pending.length === 1, 'First reentry pending');
    settings.click();
    await until(() => pending.length === 2, 'Replacement reentry pending');
    assert.equal(pending[0].signal.aborted, true);
    pending[1].resolve(response(503, { message: 'Settings unavailable' }));
    await until(() => ui.get('#app-status').textContent.includes('Settings unavailable'), 'Failure reported');
    pending[0].resolve(response(200, { ...latest, version: 'retired' }));
    await settle();
    assert.equal(ui.get('#queue-view').hidden, false);
    assert.equal(ui.get('#settings-version').value, 'settings-v1');
    settings.click();
    await until(() => pending.length === 3, 'Retry still requests current Settings');
    pending[2].resolve(response(200, latest));
    await until(() => !ui.get('#settings-view').hidden, 'Retry accepted');
    assert.equal(ui.get('#settings-version').value, 'settings-v2');
    assertSettingsRecoveryRetired(ui);
  }));

for (const replacement of ['explicit Reload', 'a different library']) {
  test(`Settings reentry after accepting ${replacement} reads once for the new visit`, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const latest = await interruptSettingsRead(ui, '2', 'discard');
      const reload = replacement === 'explicit Reload';
      let reads = 0;
      ui.setApi(({ pathname }) => {
        if (!pathname.endsWith('/settings')) return;
        reads++;
        return response(200, reload ? latest : { ...settingsSnapshot('3'), version: 'library-b' });
      });
      if (reload) ui.get('#settings-refresh').click();
      else {
        const scope = ui.get('#settings-scope');
        scope.value = '3';
        scope.dispatchEvent(new ui.dom.window.Event('change'));
      }
      const version = reload ? 'settings-v2' : 'library-b';
      await until(() => ui.get('#settings-version').value === version, 'Replacement accepted');
      assert.equal(reads, 1, 'accepting the current snapshot needs no duplicate read');
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Clean departure accepted');
      ui.get('[data-view="settings"]').click();
      await until(() => !ui.get('#settings-view').hidden, 'Settings reentered');
      assert.equal(ui.get('#settings-version').value, version);
      assert.equal(reads, 2, 'a new visit requires its own authoritative read');
    }));
}

test('Failed initial Requests count recovers on an Additional copies refresh without rendering a hidden table', async () => {
  let reads = 0;
  await fixture('?stage=additional_copies&scope=2&request=71', async ui => {
    assert.equal(ui.get('#request-dialog').open, true);
    assert.equal(ui.get('#requests-count').textContent, '');
    assert.match(ui.get('#requests-count-state').textContent, /unavailable/);
    assert.equal(reads, 1);
    await ui.closeDetail();
    ui.get('#refresh-additional-copies').click();
    await until(() => ui.get('#requests-count').textContent === ' (1)', 'count recovered outside Requests');
    assert.equal(ui.get('#queue-view').hidden, true);
    assert.equal(ui.get('#request-grid table'), null);
    ui.get('[data-view="queue"]').click();
    await until(() => ui.get('#request-grid .request-title-link'), 'accepted hidden result available on entry');
    assert.equal(reads, 2, 'queue entry reuses the recovered scope');
  }, { copyRequest: {}, api: ({ pathname, request }) => {
    if (pathname.endsWith('/title-requests/queue')) {
      reads++;
      return reads === 1 ? response(503, {}) : response(200, { scope: '2', items: [request], organizations: [] });
    }
  } });
});
test('Requests navigation shares an outstanding initial count with queue entry and uses the effective Suggestions filters', async () => {
  let complete;
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: String(i + 1), title: i < 5 ? 'Match' : 'Other', status: i === 20 ? 'outstanding_purchase' : 'suggestion',
    claimedByStaffUserId: i < 8 ? null : '21', workflowTags: i < 4 ? ['Selected'] : [], relatedRequests: { count: i < 3 ? 1 : 0 }
  }));
  await fixture('?stage=profile', async ui => {
    const count = value => until(() => ui.get('#requests-count').textContent === ` (${value})`, `Suggestions badge shows ${value}`);
    const reads = () => ui.calls.filter(call => call.url.includes('/title-requests/queue'));
    assert.equal(reads().length, 1);
    assert.match(ui.get('#requests-count-state').textContent, /loading/);
    assert.equal(ui.get('#request-grid table'), null);
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'entered Requests while loading');
    complete(response(200, { scope: 'all', items, organizations: [] }));
    await until(() => ui.get('.request-title-link'), 'accepted rows');
    await count(20); assert.equal(reads().length, 1);
    const select = (selector, value) => {
      const input = ui.get(selector); input.value = value; input.dispatchEvent(new ui.dom.window.Event('change'));
    };
    select('#claim-filter', 'unclaimed'); await count(8);
    const beforeSearch = reads().length;
    ui.edit('#request-search', 'M'); ui.edit('#request-search', 'Mat'); ui.edit('#request-search', 'Match');
    await count(5);
    assert.equal(reads().length, beforeSearch + 1, 'Typing sends one debounced query.');
    assert.equal(JSON.parse(reads().at(-1).init.body).search, 'Match');
    select('#tag-filter', 'Selected'); await count(4);
    select('#similar-filter', 'similar'); await count(3);
    ui.get('[data-status="outstanding_purchase"]').click();
    await until(() => ui.get('[data-status="outstanding_purchase"]').getAttribute('aria-selected') === 'true', 'Purchases selected');
    await count(8); select('#claim-filter', 'all'); await count(20);
    ui.edit('#request-search', 'absent'); select('#tag-filter', 'Selected'); await count(20);
    ui.get('[data-status="suggestion"]').click();
    await until(() => ui.get('[data-status="suggestion"]').getAttribute('aria-selected') === 'true' &&
      !ui.get('#refresh-queue').disabled && ui.get('#request-grid .gridjs-summary')?.textContent === 'Showing 1 to 20 of 20 results',
    'Suggestions restored');
    ui.edit('#request-search', 'Match'); await count(5);
    ui.get('#profile-button').click(); await until(() => !ui.get('#profile-view').hidden, 'returned to Profile'); await count(20);
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden && ui.get('.gridjs-summary')?.textContent === 'Showing 1 to 20 of 20 results', 'reset results');
    await count(20);
  }, { titleItems: items,
    api: ({ pathname }) => pathname.endsWith('/title-requests/queue') && !complete ? new Promise(resolve => { complete = resolve; }) : undefined });
});
for (const scope of ['system', '2']) {
  test(`Settings navigation recovery: ${scope} committed save restores Reset after switching to a library`, () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
      const form = ui.get('#settings-form');
      const saveActions = ui.get('.settings-save-bar .form-actions');
      const trigger = ui.get('#settings-reset-trigger');
      const actions = ui.get('#settings-reset-actions');
      const resetAll = ui.get('#settings-reset');
      const resetIndividual = ui.get('#settings-reset-individual');
      let finishSave, targetReads = 0;
      ui.setApi(({ pathname, init, parsed }) => {
        if (!pathname.endsWith('/settings')) return;
        if (init.method === 'POST') {
          assert.equal(JSON.parse(init.body).orgId, scope);
          return new Promise(resolve => { finishSave = resolve; });
        }
        const requested = parsed.searchParams.get('orgId');
        if (requested === scope) return response(503, { message: 'Saved Settings could not be reloaded' });
        if (requested === '3') targetReads++;
      });

      assert.equal(trigger.hidden, scope === 'system');
      assert.equal(trigger.disabled, scope === 'system');
      ui.edit('#patron-login-note', 'Committed note before a failed reload');
      ui.get('#settings-save').click();
      await until(() => finishSave, 'save is pending');
      assert.equal(trigger.disabled, true);
      assert.equal(form.inert, true);
      assert.equal(saveActions.inert, true);
      finishSave(response(200, { code: 'saved', data: { orgId: scope, version: 'saved-v2' } }));
      await until(() => ui.get('#settings-save-title').textContent === 'Saved; reload needed' &&
        !form.hasAttribute('aria-busy'), 'committed save awaits an authoritative reload');
      assert.match(ui.get('#settings-message').textContent, /Settings saved, but current values could not be refreshed/);
      assert.equal(form.inert, true);
      assert.equal(saveActions.inert, true);
      assert.equal(trigger.hidden, scope === 'system');
      assert.equal(trigger.disabled, true);

      const scopeSelector = ui.get('#settings-scope');
      scopeSelector.value = '3';
      scopeSelector.dispatchEvent(new ui.dom.window.Event('change'));
      await until(() => ui.params().get('settingsScope') === '3', 'library scope is accepted');
      assert.equal(form.hidden, false);
      assert.equal(form.inert, false);
      assert.equal(saveActions.inert, false);
      assert.equal(ui.get('#patron-login-note').value, 'Saved login note');
      assert.equal(ui.get('#patron-login-note').disabled, false);
      assert.equal(trigger.hidden, false);
      assert.equal(trigger.disabled, false, 'Reset is available as soon as the library is accepted');

      trigger.click();
      assert.equal(actions.open, true);
      assert.equal(resetAll.disabled, false);
      assert.equal(resetIndividual.disabled, false);
      resetIndividual.focus();
      actions.dispatchEvent(new ui.dom.window.Event('cancel', { cancelable: true }));
      assert.equal(actions.open, false);
      assert.equal(ui.dom.window.document.activeElement, trigger);
      assert.equal(targetReads, 1, 'Reset works after the one scope read');
      assert.equal(ui.calls.some(call => call.url.includes('/settings/reset')), false, 'Cancel sends no reset');
    }));

  test(`Settings navigation recovery: ${scope} conflict discard requires a current version`, () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
      const submit = () => ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
      const reads = () => ui.calls.filter(call => call.url.includes('/settings?')).length;
      const versions = [];
      let rejectReload = true, releaseRecovery, saved = false;
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/settings')) return;
        if (init.method === 'POST') {
          versions.push(JSON.parse(init.body).version);
          if (versions.length === 1) return response(409, { code: 'stale_version' });
          saved = true;
          return response(200, { code: 'saved', data: { orgId: scope, version: 'current-v3' } });
        }
        if (rejectReload) return response(503, { message: 'Current settings unavailable' });
        if (saved) return response(200, { ...settingsSnapshot(scope), version: 'current-v3' });
        return new Promise(resolve => { releaseRecovery = resolve; });
      });
      const exactDraft = 'Keep my exact\n  conflicting draft';
      ui.edit('#patron-login-note', exactDraft); submit();
      await until(() => ui.get('#settings-save-title').textContent === 'Conflict; edits retained', 'save rejects the stale version');
      const initialReads = reads();
      ui.get('#settings-refresh').click(); await settle();
      assert.equal(reads(), initialReads, 'cancelled reload does not fetch or replace the draft');
      ui.get('[data-view="profile"]').click(); await settle();
      assert.equal(ui.get('#settings-view').hidden, false, 'cancelled departure retains Settings');
      assert.equal(ui.get('#patron-login-note').value, exactDraft);
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.equal(ui.get('#settings-save').disabled, true);

      ui.allowDiscard(); ui.get('#settings-refresh').click();
      await until(() => /Current settings unavailable/.test(ui.get('#settings-message').textContent), 'failed explicit reload is reported');
      assert.equal(ui.get('#patron-login-note').value, exactDraft, 'failed reload preserves the authorized source until a replacement succeeds');
      assert.equal(ui.get('#settings-save-title').textContent, 'Conflict; edits retained');
      submit(); await settle(); assert.deepEqual(versions, ['settings-v1']);

      ui.get('[data-view="profile"]').click();
      await until(() => !ui.get('#profile-view').hidden, 'confirmed discard navigates to Profile');
      assert.equal(ui.get('#patron-login-note').value, 'Saved login note');
      assert.match(ui.get('#settings-save-title').textContent, /Conflict/, 'cached discard does not resolve the known conflict');
      assert.equal(ui.get('#save-branding-logo').disabled, true, 'version-dependent mutations remain unavailable');
      ui.edit('#patron-login-note', 'Attempt to reuse the rejected version'); submit(); await settle();
      assert.equal(ui.get('#settings-save').disabled, true);
      assert.deepEqual(versions, ['settings-v1'], 'a new edit cannot submit the rejected version after cached discard');
      ui.edit('#patron-login-note', 'Saved login note');
      const beforeReturn = reads();
      ui.get('[data-view="settings"]').click();
      await until(() => reads() > beforeReturn, 'same-scope return requests current Settings');
      await settle();
      assert.equal(ui.get('#profile-view').hidden, false, 'failed recovery keeps the accepted navigation context');
      assert.equal(ui.get('#settings-version').value, 'settings-v1');
      assert.match(ui.get('#settings-save-title').textContent, /Conflict/);

      rejectReload = false; ui.get('[data-view="settings"]').click();
      await until(() => releaseRecovery, 'replacement snapshot is pending');
      assert.equal(ui.get('#profile-view').hidden, false);
      assert.equal(ui.get('#settings-version').value, 'settings-v1', 'rejected version is retained until authoritative acceptance');
      assert.deepEqual(versions, ['settings-v1'], 'the rejected version cannot be resubmitted before recovery');
      releaseRecovery(response(200, { ...settingsSnapshot(scope), version: 'current-v2' }));
      await until(() => !ui.get('#settings-view').hidden && ui.get('#settings-version').value === 'current-v2', 'current snapshot is accepted');
      ui.edit('#patron-login-note', 'New edit on the current version');
      assert.equal(ui.get('#settings-save').disabled, false);
      submit();
      await until(() => ui.get('#settings-message').textContent === 'Settings saved.', 'save succeeds after recovery');
      assert.deepEqual(versions, ['settings-v1', 'current-v2']);
      assert.equal(ui.get('#settings-version').value, 'current-v3');
    }));

  for (const late of ['before replacement', 'during newer refresh']) {
    test(`Settings navigation recovery: ${scope} interrupted refresh with late completion ${late}`, () =>
      fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
        const pending = [], versions = [];
        let saved = false;
        ui.setApi(({ pathname, init }) => {
          if (!pathname.endsWith('/settings')) return;
          if (init.method === 'POST') {
            versions.push(JSON.parse(init.body).version); saved = true;
            return response(200, { code: 'saved', data: { orgId: scope, version: 'saved-v5' } });
          }
          if (saved) return response(200, { ...settingsSnapshot(scope), version: 'saved-v5' });
          return new Promise(resolve => pending.push({ signal: init.signal, resolve }));
        });
        ui.get('#settings-refresh').click(); await until(() => pending.length === 1, 'refresh is pending');
        assert.equal(ui.get('#settings-refresh').disabled, true);
        ui.get('[data-view="profile"]').click();
        await until(() => !ui.get('#profile-view').hidden, 'departure interrupts the refresh');
        assert.equal(pending[0].signal.aborted, true);
        ui.get('[data-view="settings"]').click();
        await until(() => pending.length === 2, 'same-scope return starts an authoritative replacement read');
        const completeRetired = async () => {
          // Deliberately ignore abort, as a transport may complete after retirement.
          pending[0].resolve(response(200, { ...settingsSnapshot(scope), version: 'retired-version' }));
          await settle();
        };
        if (late === 'before replacement') {
          await completeRetired();
          assert.equal(ui.get('#profile-view').hidden, false, 'retired completion cannot activate Settings');
        }
        pending[1].resolve(response(200, { ...settingsSnapshot(scope), version: 'recovered-v2' }));
        await until(() => !ui.get('#settings-view').hidden && ui.get('#settings-version').value === 'recovered-v2', 'replacement read recovers Settings');
        assert.equal(ui.get('#settings-refresh').disabled, false);
        ui.edit('#patron-login-note', 'Discard after interrupted refresh');
        assert.equal(ui.get('#settings-save').disabled, false, 'validated organization catalog enables Save normally');
        assert.equal(ui.get('#settings-discard').hidden, false);
        ui.allowDiscard(); ui.get('#settings-discard').click();
        await until(() => pending.length === 3, 'Discard can confirm and reload after recovery');
        assert.equal(ui.get('#settings-refresh').disabled, true);
        assert.equal(ui.get('#settings-message').textContent, 'Discarding settings changes...');
        if (late === 'during newer refresh') {
          await completeRetired();
          assert.equal(ui.get('#settings-version').value, 'recovered-v2');
          assert.equal(ui.get('#patron-login-note').value, 'Discard after interrupted refresh');
          assert.equal(ui.get('#settings-refresh').disabled, true, 'retired finally cannot release the newer read');
          assert.equal(ui.get('#settings-message').textContent, 'Discarding settings changes...');
        }
        pending[2].resolve(response(200, { ...settingsSnapshot(scope), version: 'recovered-v3' }));
        await until(() => ui.get('#settings-discard').hidden && !ui.get('#settings-refresh').disabled, 'Discard accepts current values and clears loading');
        assert.equal(ui.get('#settings-version').value, 'recovered-v3');
        ui.get('#settings-refresh').click(); await until(() => pending.length === 4, 'Refresh is reusable');
        pending[3].resolve(response(200, { ...settingsSnapshot(scope), version: 'recovered-v4' }));
        await until(() => !ui.get('#settings-refresh').disabled, 'repeated Refresh completes');
        ui.edit('#patron-login-note', 'Save after interrupted refresh');
        assert.equal(ui.get('#settings-save').disabled, false);
        ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
        await until(() => ui.get('#settings-message').textContent === 'Settings saved.', 'Save succeeds after interrupted refresh');
        assert.deepEqual(versions, ['recovered-v4']);
        assert.equal(ui.get('#settings-version').value, 'saved-v5');
      }));
  }
}

test('Settings Discard keeps a newer System draft savable after a valid read', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const retained = 'Newer System login note';
    const snapshot = settingsSnapshot('system');
    const read = Promise.withResolvers();
    const refresh = ui.get('#settings-refresh');
    const save = ui.get('#settings-save');
    const message = ui.get('#settings-message');
    const detail = ui.get('#settings-save-detail');
    let holdRead = true;
    let payload;
    ui.setApi(({ pathname, init }) => {
      if (!pathname.endsWith('/settings')) return;
      if (init.method !== 'POST') return holdRead ? read.promise : response(200, snapshot);
      payload = JSON.parse(init.body);
      snapshot.stored.configuredSystem.patron.loginNote = payload.patron.loginNote;
      snapshot.version = 'settings-v2';
      return response(200, { code: 'saved', data: { orgId: 'system', version: snapshot.version } });
    });

    ui.edit('#patron-login-note', 'Initial System draft');
    assert.equal(save.disabled, false);
    ui.allowDiscard();
    ui.get('#settings-discard').click();
    await until(() => refresh.disabled, 'confirmed Discard starts a reload');
    assert.equal(save.disabled, true, 'System Save waits for the organization catalog read');
    ui.edit('#patron-login-note', retained);
    holdRead = false;
    read.resolve(response(200, { ...snapshot, version: 'unaccepted-version' }));
    await until(() => !refresh.disabled, 'reload settles without applying the response');
    assert.match(message.textContent, /Settings edits changed during reload/);
    assert.doesNotMatch(detail.textContent, /organization list is unavailable or incomplete/i);
    assert.equal(ui.get('#patron-login-note').value, retained);
    assert.equal(save.disabled, false, 'the retained draft can still use the accepted catalog');

    save.click();
    await until(() => message.textContent === 'Settings saved.' && ui.get('.settings-save-bar').hidden,
      'the retained draft is saved and reloaded');
    assert.equal(payload.patron.loginNote, retained);
    assert.equal(payload.version, 'settings-v1', 'Save uses the version of the accepted Settings snapshot');
    assert.equal(ui.get('#patron-login-note').value, retained);

    const incompleteRead = Promise.withResolvers();
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/organizations')) return incompleteRead.promise;
    });
    ui.edit('#patron-login-note', 'Next System draft');
    ui.get('#settings-discard').click();
    await until(() => refresh.disabled, 'a second Discard starts a reload');
    ui.edit('#patron-login-note', 'Newer draft during the incomplete read');
    incompleteRead.resolve(response(200, { code: 'ok', data: [systemOrganization] }));
    await until(() => !refresh.disabled, 'incomplete catalog is rejected');
    assert.match(message.textContent, /organization list is missing library rows/i);
    assert.equal(ui.get('#patron-login-note').value, 'Newer draft during the incomplete read');
    assert.equal(save.disabled, true, 'an incomplete catalog blocks Save even with a previously accepted catalog');
  }));

test('Settings discard feedback survives failure and retires with its scope', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    const pending = [];
    const discard = ui.get('#settings-discard');
    const message = ui.get('#settings-message');
    const progress = 'Discarding settings changes...';
    let holdNewScope = false;
    ui.setApi(({ pathname, init, parsed }) => {
      if (!pathname.endsWith('/settings')) return;
      if (parsed.searchParams.get('orgId') === '3' && !holdNewScope) return;
      return new Promise(resolve => pending.push({ signal: init.signal, resolve }));
    });

    const before = message.textContent;
    const draft = 'Draft awaiting discard';
    ui.edit('#patron-login-note', draft);
    discard.click();
    await settle();
    assert.equal(pending.length, 0, 'Cancelling Discard sends no request');
    assert.equal(message.textContent, before);

    ui.allowDiscard();
    discard.click();
    await until(() => pending.length === 1, 'confirmed discard starts a reload');
    assert.equal(message.textContent, progress);
    pending[0].resolve(response(503, { message: 'Current settings unavailable' }));
    await until(() => message.textContent === 'Current settings unavailable', 'failed discard reports the reload error');
    assert.equal(ui.get('#patron-login-note').value, draft);
    assert.equal(ui.get('.settings-save-bar').hidden, false);

    discard.click();
    await until(() => pending.length === 2, 'second discard reload is pending');
    assert.equal(message.textContent, progress);
    const scope = ui.get('#settings-scope');
    scope.value = '3';
    scope.dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => ui.params().get('settingsScope') === '3', 'new scope supersedes the unfinished discard');
    assert.equal(pending[1].signal.aborted, true);
    assert.notEqual(message.textContent, progress, 'retired progress clears before the old transport settles');
    assert.equal(ui.get('#settings-save-detail').textContent, '');

    holdNewScope = true;
    ui.get('#settings-refresh').click();
    await until(() => pending.length === 3, 'new library reload has started');
    pending[1].resolve(response(200, { ...settingsSnapshot('2'), version: 'retired-discard' }));
    await settle();
    assert.equal(message.textContent, 'Loading settings...');
    assert.notEqual(ui.get('#settings-version').value, 'retired-discard');
    pending[2].resolve(response(503, { message: 'New library reload failed' }));
    await until(() => message.textContent === 'New library reload failed', 'newer feedback remains current');
  }));

for (const [operation, focused, accepted] of [
  ['discard', 'enabled', 'same control'],
  ['refresh', 'enabled', 'same control'],
  ['discard', 'down', 'same control'],
  ['refresh', 'label', 'removed row'],
  ['refresh', 'creator', 'removed row'],
  ['scope change', 'creator', 'different scope'],
  ['discard', 'login note', 'unrelated control']
]) {
  test('Settings saved-row focus after ' + operation + ': ' + focused + ', ' + accepted, () => {
    const snapshot = settingsSnapshot('2');
    const first = { id: 'book', label: 'Printed book', enabled: true, sortOrder: 10 };
    const second = { id: 'video', label: 'Video', enabled: true, sortOrder: 20 };
    snapshot.stored.configuredSystem.publicationOptions = { exists: true, values: [first, second] };
    snapshot.stored.publicationOptions = [first, second].map(row => ({ ...row, organizationId: 1 }));
    snapshot.effective.publicationOptions = ['Printed book', 'Video'];
    snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = true;
    setSavedCreators(snapshot);
    const panel = focused === 'creator' ? 'workflow' : 'patron';
    return fixture('?stage=settings&settingsScope=2#settings-' + panel, async ui => {
      const selected = '#publication-options-editor [data-option-id="book"] ';
      const selector = focused === 'creator' ? '#common-creators-editor input'
        : focused === 'login note' ? '#patron-login-note'
        : selected + (focused === 'down' ? '[data-row-action="down"]' : '[data-publication-field="' + focused + '"]');
      const original = ui.get(selector);
      const completion = Promise.withResolvers();
      const reload = ui.get('#settings-refresh');
      let started = false;
      ui.setApi(({ pathname }) => {
        if (!pathname.endsWith('/settings')) return;
        started = true;
        return completion.promise;
      });
      ui.edit('#patron-login-note', 'Draft before the delayed read');
      ui.allowDiscard();
      if (operation === 'scope change') {
        const select = ui.get('#settings-scope');
        select.value = '3';
        select.dispatchEvent(new ui.dom.window.Event('change'));
      } else {
        ui.get('#settings-' + operation).click();
      }
      await until(() => started, 'Authorized read is pending');
      if (operation === 'scope change') {
        original.focus();
        assert.ok(document.activeElement === original);
      } else {
        assert.equal(actionable(original), false, 'Explicit read owns the editor');
        assert.ok(document.activeElement === available(ui.get('#settings-cancel-loading')));
      }
      if (accepted === 'removed row') {
        snapshot.stored.configuredSystem.publicationOptions.values = [second];
        snapshot.stored.publicationOptions = [{ ...second, organizationId: 1 }];
        snapshot.effective.publicationOptions = ['Video'];
        snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = false;
        setSavedCreators(snapshot, []);
      }
      completion.resolve(response(200, { ...(accepted === 'different scope' ? settingsSnapshot('3') : snapshot), version: 'reloaded' }));
      await until(() => !reload.disabled && ui.get('#settings-version').value === 'reloaded', 'Read is accepted');
      if (accepted === 'different scope') {
        assert.equal(ui.params().get('settingsScope'), '3');
        assert.notEqual(ui.dom.window.document.activeElement, ui.get('#common-authors-enabled'),
          'Retired row focus cannot move to the new scope’s Creator toggle.');
        return;
      }
      if (accepted === 'removed row') assert.ok(!original.isConnected);
      else assert.ok(actionable(ui.get(selector)), 'The returned editor is available');
      assert.ok(document.activeElement === available(reload), 'Reload receives focus after the footer disappears');
    }, { api: ({ pathname }) => pathname.endsWith('/settings') ? response(200, snapshot) : undefined });
  });
}

for (const newer of ['none', 'Settings', 'application only']) {
  test('Settings native validation follows the current message with newer notice: ' + newer, () => {
    const snapshot = settingsSnapshot('2');
    snapshot.stored.libraryOverride.patron.loginNote = 'Library note';
    return fixture('?stage=settings&settingsScope=2#settings-workflow', async ui => {
      const limit = ui.get('#suggestion-limit');
      const detail = ui.get('#settings-save-detail');
      const header = ui.get('#settings-message');
      const status = ui.get('#app-status');
      let invalidEvents = 0;
      limit.addEventListener('invalid', () => invalidEvents++);
      const editLimit = (value, message) => {
        // jsdom supplies the same generic message for both range failures.
        limit.setCustomValidity(message);
        ui.edit('#suggestion-limit', value);
      };
      const minimum = 'Correct Weekly suggestion limit in Workflow. Too low.';
      const maximum = 'Correct Weekly suggestion limit in Workflow. Too high.';
      let recovery = '';
      if (newer === 'Settings') {
        ui.allowDiscard();
        ui.edit('#patron-login-note', 'Retained draft');
        ui.setApi(({ pathname }) => pathname.endsWith('/settings') ? response(503, { message: 'Discard failed.' }) : undefined);
        ui.get('#settings-discard').click();
        await until(() => header.textContent === 'Discard failed.' && !ui.get('#settings-refresh').disabled, 'Discard failed');
        recovery = detail.textContent;
        assert.match(recovery, /Discard failed\. Try Discard changes again\./);
      }
      editLimit('0', 'Too low.');
      ui.get('#settings-save').click();
      assert.equal(limit.validity.rangeUnderflow, true);
      assert.equal(header.textContent, minimum);
      assert.equal(status.textContent, minimum);
      assert.equal(invalidEvents, 1);
      const originalAnnouncement = status.firstChild;
      ui.edit('#email-from-name', 'Different sender');
      editLimit('-1', 'Too low.');
      assert.ok(status.firstChild === originalAnnouncement, 'Unchanged guidance is not announced again.');
      assert.equal(detail.textContent, [recovery, minimum].filter(Boolean).join(' '));

      if (newer === 'Settings') {
        ui.get('#save-branding-logo').click();
        await until(() => header.textContent === 'Choose an image before saving the logo.', 'Logo notice announced');
        assert.equal(status.textContent, header.textContent);
      } else if (newer === 'application only') {
        ui.get('#settings-reset-trigger').click();
        ui.get('#settings-reset-individual').click();
        ui.get('[data-reset-choice]').click();
        assert.match(status.textContent, /^Showing .* in Patron/);
        assert.equal(header.textContent, minimum);
      }
      const announcement = status.textContent;
      const focus = ui.dom.window.document.activeElement;
      const workflowHidden = ui.get('#settings-workflow').hidden;
      const check = expected => {
        assert.equal(detail.textContent, [recovery, expected].filter(Boolean).join(' '));
        assert.equal(header.textContent, newer === 'Settings' ? announcement : expected);
        assert.equal(status.textContent, newer === 'none' ? expected : announcement);
        assert.ok(ui.dom.window.document.activeElement === focus);
        assert.equal(ui.get('#settings-workflow').hidden, workflowHidden);
        assert.equal(invalidEvents, 1, 'Only Save reports native validity.');
      };
      editLimit('1001', 'Too high.');
      assert.equal(limit.validity.rangeOverflow, true);
      check(maximum);
      editLimit('0', 'Too low.');
      check(minimum);
      if (newer === 'application only') {
        limit.disabled = true;
        ui.edit('#email-from-name', 'Next sender');
      } else {
        editLimit('10', '');
      }
      check('');
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }, { api: ({ pathname }) => pathname.endsWith('/settings') ? response(200, snapshot) : undefined });
  });
}

for (const action of ['delete', 'add another']) {
  test('Settings lifecycle retires provider validation on ' + action, () =>
    fixture('?stage=settings&settingsScope=system#settings-workflow', async ui => {
      const url = '#external-search-provider-editor input[type="url"]';
      const detail = ui.get('#settings-save-detail');
      ui.get('#add-provider').click();
      const owner = ui.get(url);
      ui.edit(url, 'invalid URL');
      ui.get('#settings-save').click();
      assert.match(detail.textContent, /Correct URL template/);
      const error = detail.textContent;
      ui.edit('#email-from-name', 'Another sender');
      assert.equal(detail.textContent, error, 'An unrelated edit leaves the invalid field actionable.');
      ui.edit('#email-from-name', 'System');
      ui.get(action === 'delete' ? '#external-search-provider-editor [data-row-action="delete"]' : '#add-provider').click();
      assert.equal(owner.isConnected, false);
      assert.equal(detail.textContent, '');
      assert.equal(ui.get('#settings-message').textContent, '');
      assert.equal(ui.get('#app-status').textContent, '');
      ui.edit('#patron-login-note', 'Next draft');
      assert.equal(detail.textContent, '');
      if (action !== 'delete') {
        ui.get('#settings-save').click();
        assert.equal(detail.textContent, error, 'Save validates the replacement field.');
      }
    }));
}

for (const collapsed of [false, true]) {
  test('Settings feedback targets the blank Creator from Success title (collapsed: ' + collapsed + ')', () => {
    const snapshot = settingsSnapshot('system');
    snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = true;
    setSavedCreators(snapshot);
    return fixture('?stage=settings&settingsScope=system#settings-workflow', async ui => {
      const selector = '#common-creators-editor input[data-domain-editable]';
      const creator = ui.get(selector);
      const title = ui.get('#patron-success-title');
      const feedback = () => ['#settings-message', '#settings-save-detail', '#app-status'].map(id => ui.get(id).textContent);
      const error = 'Remove or complete blank creator rows before saving.';
      ui.edit(selector, '');
      if (collapsed) ui.get('#common-authors-enabled').click();
      ui.get('#settings-nav-patron').click();
      ui.edit('#patron-success-title', 'Submitted');
      title.focus();
      submitForm(ui, ui.get('#settings-form'));
      assert.deepEqual(feedback(), [error, error, error]);
      assert.equal(title.hasAttribute('aria-describedby'), false);
      assert.equal(ui.get('#settings-workflow').hidden, false);
      assert.equal(ui.get('#common-authors-enabled').checked, !collapsed);
      assert.equal(ui.get('#common-authors-options').hidden, false);
      assert.ok(!creator.inert && !creator.matches(':disabled') && creator === ui.dom.window.document.activeElement);
      assert.equal(creator.getAttribute('aria-describedby'), 'settings-draft-error');
      creator.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      assert.deepEqual(feedback(), [error, error, error]);
      ui.edit(selector, ' ');
      assert.deepEqual(feedback(), [error, error, error], 'Whitespace still fails the blank Creator check.');
      assert.equal(creator.getAttribute('aria-describedby'), 'settings-draft-error');
      assert.equal(ui.get('#settings-draft-error').textContent, error);
      submitForm(ui, ui.get('#settings-form'));
      assert.deepEqual(feedback(), [error, error, error]);
      ui.edit(selector, 'Corrected creator');
      assert.deepEqual(feedback(), ['', '', '']);
      assert.equal(ui.get('#settings-draft-error'), null);
      assert.equal(creator.hasAttribute('aria-describedby'), false);
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }, { api: ({ pathname }) => pathname.endsWith('/settings') ? response(200, snapshot) : undefined });
  });
}

test('Settings feedback keeps an incomplete Creator row at form level', () => {
  const snapshot = settingsSnapshot('system');
  snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = true;
  setSavedCreators(snapshot);
  return fixture('?stage=settings&settingsScope=system#settings-workflow', async ui => {
    ui.edit('#common-authors-label', 'Authors');
    ui.get('#common-creators-editor input[data-domain-editable]').remove();
    ui.get('#common-authors-label').focus();
    submitForm(ui, ui.get('#settings-form'));
    const error = ui.get('#settings-save-detail').textContent;
    assert.match(error, /incomplete|blank creator/);
    assert.equal(ui.get('#settings-message').textContent, error);
    assert.equal(ui.get('#app-status').textContent, error);
    assert.equal(ui.get('#settings-draft-error'), null);
    assert.ok(ui.dom.window.document.activeElement === ui.get('#settings-save'));
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }, { api: ({ pathname }) => pathname.endsWith('/settings') ? response(200, snapshot) : undefined });
});

test('Settings keeps the blank Creator correction with its row through equivalent moves', () => {
  const snapshot = settingsSnapshot('2');
  snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = true;
  setSavedCreators(snapshot, ['First', 'Second']);
  return fixture('?stage=settings&settingsScope=2#settings-workflow', async ui => {
    const first = '#common-creators-editor [data-domain-row]:first-child ';
    const last = '#common-creators-editor [data-domain-row]:last-child ';
    const error = 'Remove or complete blank creator rows before saving.';
    const detail = ui.get('#settings-save-detail');
    const check = (owner, other) => {
      const input = ui.get(owner + 'input');
      assert.equal(input.getAttribute('aria-describedby'), 'common-authors-label settings-draft-error');
      assert.equal(input.nextElementSibling, ui.get('#settings-draft-error'));
      assert.equal(input.nextElementSibling.textContent, error);
      assert.equal(ui.get(other + 'input').hasAttribute('aria-describedby'), false);
      assert.equal(detail.textContent, error);
    };
    ui.edit(first + 'input', '');
    ui.edit(last + 'input', '');
    ui.get(first + 'input').setAttribute('aria-describedby', 'common-authors-label');
    ui.get('#settings-save').click();
    check(first, last);
    ui.get(first + '[data-row-action="down"]').click();
    check(last, first);
    ui.edit('#common-authors-label', 'Unrelated label');
    ui.get('#add-common-creator').click();
    ui.get(last + '[data-row-action="delete"]').click();
    check(last, first);
    ui.get(last + '[data-row-action="up"]').click();
    check(first, last);
    ui.edit(first + 'input', '   ');
    check(first, last);
    ui.edit(first + 'input', 'Corrected');
    assert.equal(ui.get(first + 'input').getAttribute('aria-describedby'), 'common-authors-label');
    assert.equal(ui.get('#settings-draft-error'), null);
    ui.get('#settings-save').click();
    assert.equal(ui.get(last + 'input').getAttribute('aria-describedby'), 'settings-draft-error');
    assert.equal(staffWrites(ui).length, 0);
    ui.get(last + '[data-row-action="delete"]').click();
    assert.equal(ui.get('#settings-draft-error'), null);
    assert.equal(detail.textContent, '');
    ui.edit(first + 'input', '');
    ui.get('#settings-save').click();
    assert.equal(detail.textContent, error);
    ui.allowDiscard();
    ui.get('#settings-discard').click();
    await until(() => ui.get('.settings-save-bar').hidden, 'Accepted discard');
    assert.equal(ui.get(first + 'input').value, 'First');
    assert.equal(ui.get('#settings-draft-error'), null);
    assert.equal(staffWrites(ui).length, 0);
  }, { api: ({ pathname }) => pathname.endsWith('/settings') ? response(200, snapshot) : undefined });
});

for (const outcome of ['cancel', 'reject', 'commit', 'remove creator']) {
  test('Settings lifecycle of a Creator correction on ' + outcome, () => {
    const snapshot = settingsSnapshot('2');
    snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = true;
    setSavedCreators(snapshot);
    return fixture('?stage=settings&settingsScope=2#settings-workflow', async ui => {
      const selector = '#common-creators-editor input[data-domain-editable]';
      const creator = ui.get(selector);
      const detail = ui.get('#settings-save-detail');
      const form = ui.get('#settings-form');
      const validation = 'Remove or complete blank creator rows before saving.';
      creator.setAttribute('aria-describedby', 'existing-help');
      ui.edit(selector, '');
      creator.focus();
      submitForm(ui, form);
      assert.equal(detail.textContent, validation);
      const correction = ui.get('#settings-draft-error');
      assert.equal(correction.textContent, validation);
      assert.equal(creator.getAttribute('aria-describedby'), 'existing-help settings-draft-error');
      if (outcome === 'remove creator') {
        ui.allowDiscard();
        ui.get('#save-branding-logo').click();
        const newer = 'Choose an image before saving the logo.';
        await until(() => ui.get('#app-status').textContent === newer, 'Newer announcement received');
        ui.get('#common-creators-editor [data-row-action="delete"]').click();
        assert.equal(creator.isConnected, false);
        assert.equal(ui.get('#settings-message').textContent, newer);
        assert.equal(ui.get('#app-status').textContent, newer);
      } else {
        let resets = 0;
        ui.setApi(({ pathname }) => {
          if (pathname.endsWith('/settings/reset')) {
            resets++;
            return outcome === 'commit'
              ? response(200, { code: 'reset', data: { orgId: '2', version: 'reset-v2' } })
              : response(400, { code: 'settings_invalid', message: 'Reset rejected' });
          }
          if (pathname.endsWith('/settings')) return response(503, { message: 'Refresh unavailable' });
        });
        if (outcome !== 'cancel') ui.allowDiscard();
        ui.get('#settings-reset-trigger').click();
        ui.get('#settings-reset').click();
        await until(() => ui.confirms.length && !form.hasAttribute('aria-busy') &&
          (outcome === 'cancel' || resets), 'Reset decision settled');
        if (outcome !== 'commit') {
          assert.equal(resets, outcome === 'cancel' ? 0 : 1);
          assert.equal(form.inert, false);
          assert.equal(creator.value, '');
          assert.equal(detail.textContent, validation);
          assert.equal(correction.isConnected, true);
          assert.equal(ui.get('#settings-save').disabled, false);
          return;
        }
        assert.equal(form.inert, true);
        assert.equal(ui.get('#settings-save').disabled, true);
        assert.match(detail.textContent, /Refresh unavailable.*Reload/);
      }
      assert.ok(!detail.textContent.includes(validation), 'The discarded draft no longer needs correction.');
      assert.equal(correction.isConnected, false);
      assert.equal(creator.getAttribute('aria-describedby'), 'existing-help');
    }, { api: ({ pathname }) => pathname.endsWith('/settings') ? response(200, snapshot) : undefined });
  });
}

test('Settings lifecycle retires inline template validation when Reset consumes the draft', () =>
  fixture('?stage=settings&settingsScope=2#settings-templates', async ui => {
    ui.get('#add-email-template').click();
    const subject = ui.get('#email-templates-editor .template-subject');
    const alert = ui.get('#email-templates-editor [role="alert"]');
    const help = subject.getAttribute('aria-describedby');
    ui.get('#settings-save').click();
    assert.match(alert.textContent, /Subject is required/);
    assert.equal(subject.getAttribute('aria-invalid'), 'true');
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/settings/reset')) return response(200, { code: 'reset', data: { orgId: '2', version: 'reset-v2' } });
      if (pathname.endsWith('/settings')) return response(503, { message: 'Refresh unavailable' });
    });
    ui.allowDiscard();
    ui.get('#settings-reset-trigger').click();
    ui.get('#settings-reset').click();
    await until(() => ui.get('#settings-save-detail').textContent.includes('Refresh unavailable'), 'Committed reset needs recovery');
    assert.equal(alert.textContent, '');
    assert.equal(subject.hasAttribute('aria-invalid'), false);
    assert.equal(subject.getAttribute('aria-describedby'), help);
  }));

for (const operation of ['save', 'reset', 'logo', 'participation']) {
  const scope = ['save', 'reset'].includes(operation) ? '2' : 'system';
  test('Settings lifecycle retires the entire failed ' + operation + ' refresh on same-scope return', () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-patron`, async ui => {
      const error = 'Current values unavailable.';
      const status = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/settings/logo')) {
          return response(200, { code: 'branding_saved', data: { organizationId: 1, hasLogo: false, version: 'committed' } });
        }
        if (pathname.endsWith('/organizations/2/deactivate')) {
          ui.setOrganizations([systemOrganization, libraryOrganization(2, 'Library A', false), libraryOrganization(3, 'Library B')]);
          return response(200, { code: 'deactivated', data: { organizationId: 2, revokedPatronSessions: 0, version: 'org-2-v2' } });
        }
        if (!pathname.endsWith('/settings') && !pathname.endsWith('/settings/reset')) return;
        return init.method === 'POST'
          ? response(200, { code: operation === 'save' ? 'saved' : 'reset', data: { orgId: '2', version: 'committed' } })
          : response(503, { message: error });
      });
      ui.allowDiscard();
      if (operation === 'logo') ui.get('#clear-branding-logo').click();
      else if (operation === 'participation') {
        ui.get('#settings-nav-polaris').click();
        participationSwitch(ui, 2).click();
      } else {
        if (operation === 'save') ui.edit('#patron-login-note', 'Commit this edit');
        else ui.get('#settings-reset-trigger').click();
        ui.get('#settings-' + operation).click();
      }
      await until(() => status().every(message => message.includes('could not be refreshed') && message.includes(error)),
        'Both announcements include the committed operation and the read failure');
      assert.ok(ui.get('#settings-save-detail').textContent.includes(error));
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden, 'Queue accepted');
      ui.setApi(null);
      ui.get('[data-view="settings"]').click();
      await until(() => !ui.get('#settings-view').hidden && !ui.get('#settings-form').inert, 'Same scope recovered');
      assert.equal(ui.params().get('settingsScope'), scope);
      assert.equal(ui.calls.filter(postedCommand).length, 1);
      assert.equal(ui.get('.settings-save-bar').hidden, true);
      assert.equal(ui.get('#settings-save-detail').textContent, '');
      assert.deepEqual(status(), ['', '']);
    }));
}

test('Settings lifecycle keeps pending Discard progress through an unrelated scope failure', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    const pending = [];
    const scope = ui.get('#settings-scope');
    const detail = ui.get('#settings-save-detail');
    const progress = 'Discarding settings changes...';
    const error = 'Library B unavailable.';
    ui.setApi(({ pathname, parsed, init }) => {
      if (!pathname.endsWith('/settings')) return;
      if (parsed.searchParams.get('orgId') === '3') return response(503, { message: error });
      return new Promise(resolve => pending.push({ resolve, signal: init.signal }));
    });
    ui.allowDiscard();
    ui.edit('#patron-login-note', 'First edit');
    ui.get('#settings-discard').click();
    await until(() => pending.length === 1, 'First Discard pending');
    assert.equal(detail.textContent, progress);
    scope.value = '3';
    scope.dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => ui.get('#settings-message').textContent === error, 'Scope failure reported');
    assert.equal(ui.get('#app-status').textContent, error);
    assert.equal(detail.textContent, progress);
    scope.value = 'system';
    scope.dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => pending.length === 2, 'Replacement scope pending');
    pending[1].resolve(response(200, settingsSnapshot('system')));
    await until(() => ui.params().get('settingsScope') === 'system', 'Scope accepted');
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(detail.textContent, '');
    ui.edit('#patron-login-note', 'Second edit');
    ui.get('#settings-discard').click();
    await until(() => pending.length === 3, 'New Discard pending');
    pending[0].resolve(response(200, settingsSnapshot('2')));
    await settle();
    assert.equal(detail.textContent, progress);
    ui.edit('#patron-login-note', 'Saved login note');
    assert.equal(ui.get('#settings-discard').hidden, true);
    assert.equal(ui.get('.settings-save-bar').hidden, false, 'Progress remains visible even if the draft becomes clean.');
    assert.equal(detail.textContent, progress);
    pending[2].resolve(response(200, settingsSnapshot('system')));
    await until(() => ui.get('.settings-save-bar').hidden, 'New Discard settled');
    assert.equal(detail.textContent, '');
  }));

test('Settings lifecycle requires cancellation before a logo mutation can replace Discard', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const read = Promise.withResolvers();
    const write = Promise.withResolvers();
    const detail = ui.get('#settings-save-detail');
    let signal;
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/settings/logo')) return write.promise;
      if (pathname.endsWith('/settings')) {
        signal = init.signal;
        return read.promise;
      }
    });
    ui.allowDiscard();
    ui.edit('#patron-login-note', 'Pending edit');
    ui.get('#settings-discard').click();
    await until(() => signal && detail.textContent === 'Discarding settings changes...', 'Discard pending');
    ui.get('#clear-branding-logo').click();
    assert.equal(signal.aborted, false);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    available(ui.get('#settings-cancel-loading')).click();
    assert.equal(ui.get('#patron-login-note').value, 'Pending edit');
    ui.edit('#patron-login-note', 'Saved login note');
    available(ui.get('#clear-branding-logo')).click();
    await until(() => signal.aborted && ui.get('#settings-form').inert, 'Logo mutation owns the form');
    assert.doesNotMatch(detail.textContent, /Discarding/);
    read.resolve(response(200, settingsSnapshot('system')));
    write.resolve(response(400, { code: 'logo_invalid', message: 'Logo change rejected' }));
    await until(() => !ui.get('#settings-form').inert, 'Mutation settled');
    assert.doesNotMatch(detail.textContent, /Discarding/);
    assert.doesNotMatch(detail.textContent, /organization list is unavailable/i, 'Cancellation preserves the accepted catalog');
  }));

for (const operation of ['system reload', 'save', 'reset']) {
  test('Settings feedback ownership retains failed authoritative reads after ' + operation, () => {
    const scope = operation === 'system reload' ? 'system' : '2';
    return fixture('?stage=settings&settingsScope=' + scope + '#settings-patron', async ui => {
      const error = 'Authoritative settings could not be read.';
      const unrelated = 'Library B scope preview is unavailable.';
      const detail = ui.get('#settings-save-detail');
      const reload = ui.get('#settings-refresh');
      const title = ui.get('#settings-save-title');
      const save = ui.get('#settings-save');
      let committed = false;
      ui.setApi(({ pathname, parsed, init }) => {
        if (!pathname.endsWith('/settings') && !pathname.endsWith('/settings/reset')) return;
        if (init.method === 'POST') {
          committed = true;
          return response(200, { code: operation === 'save' ? 'saved' : 'reset', data: { orgId: scope, version: 'committed' } });
        }
        return response(503, { message: parsed.searchParams.get('orgId') === '3' ? unrelated : error });
      });
      const expectedTitle = operation === 'system reload' ? 'Reload needed' : 'Saved; reload needed';
      ui.allowDiscard();
      if (operation === 'system reload') reload.click();
      if (operation === 'save') { ui.edit('#patron-login-note', 'Commit this draft'); save.click(); }
      if (operation === 'reset') { ui.get('#settings-reset-trigger').click(); ui.get('#settings-reset').click(); }
      await until(() => title.textContent === expectedTitle && !reload.disabled && !ui.get('#settings-form').hasAttribute('aria-busy'),
        'The failed read leaves its recovery lock');
      assert.equal(committed, operation !== 'system reload');
      const select = ui.get('#settings-scope');
      select.value = '3';
      select.dispatchEvent(new ui.dom.window.Event('change'));
      await until(() => ui.get('#settings-message').textContent === unrelated, 'Unrelated failed scope preview is announced');
      assert.equal(select.value, scope);
      assert.equal(title.textContent, expectedTitle);
      assert.equal(save.disabled, true);
      assert.ok(detail.textContent.includes(error), 'The footer retains the specific failure alongside recovery guidance.');
      assert.match(detail.textContent, /reload/i);
      assert.doesNotMatch(detail.textContent, /discard/i);
      const retry = Promise.withResolvers();
      ui.setApi(({ pathname, parsed }) => {
        if (!pathname.endsWith('/settings')) return;
        if (parsed.searchParams.get('orgId') === '3') return response(503, { message: unrelated });
        return retry.promise;
      });
      reload.click();
      await until(() => reload.disabled, 'Recovery reload pending');
      if (operation === 'reset') {
        select.value = '3';
        select.dispatchEvent(new ui.dom.window.Event('change'));
        await until(() => ui.get('#settings-message').textContent === unrelated, 'New failure during recovery');
      }
      retry.resolve(response(200, settingsSnapshot(scope)));
      await until(() => ui.get('.settings-save-bar').hidden && !reload.disabled, 'Successful Reload retires the failure');
      assert.equal(detail.textContent, '');
      const expected = operation === 'reset' ? unrelated : '';
      assert.equal(ui.get('#settings-message').textContent, expected);
      assert.equal(ui.get('#app-status').textContent, expected);
    });
  });
}

test('Settings feedback ownership keeps a failed library Discard visible after the draft is reverted', () =>
  fixture('?stage=settings&settingsScope=2#settings-staff', async ui => {
    const error = 'The Settings read failed.';
    const footer = ui.get('.settings-save-bar');
    const detail = ui.get('#settings-save-detail');
    const discard = ui.get('#settings-discard');
    const reload = ui.get('#settings-refresh');
    ui.get('#staff-add-toggle').click();
    ui.edit('#staff-add-email', 'draft@example.org');
    ui.allowDiscard();
    ui.setApi(({ pathname }) => pathname.endsWith('/settings') ? response(503, { message: error }) : undefined);
    discard.click();
    await until(() => ui.get('#settings-message').textContent === error && !reload.disabled, 'Discard has failed');
    assert.match(detail.textContent, /Try Discard changes again/);
    ui.edit('#staff-add-email', '');
    assert.equal(discard.hidden, true, 'The draft has been reverted.');
    assert.equal(footer.hidden, false, 'The unresolved read keeps its feedback visible.');
    assert.ok(detail.textContent.includes(error));
    assert.match(detail.textContent, /Reload/);
    assert.doesNotMatch(detail.textContent, /Discard/);
    let rosterReads = 0;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/users')) { rosterReads++; return response(200, { users: [] }); }
    });
    reload.click();
    await until(() => footer.hidden && !reload.disabled, 'The footer is clean after successful recovery');
    assert.equal(rosterReads, 1);
  }, { api: ({ pathname }) => pathname.endsWith('/users') ? response(200, { data: { users: [] } }) : undefined }));

for (const exit of ['retry', 'scope change']) {
  test('Settings feedback ownership retains failed Discard through a lookup and ' + exit, () =>
    fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
      const firstError = 'Library A settings could not be read.';
      const nextError = 'The retry could not read Library A settings.';
      const lookupError = 'The patron-code lookup did not respond.';
      const draft = 'Keep this draft through failed recovery';
      const discard = ui.get('#settings-discard');
      const reload = ui.get('#settings-refresh');
      const save = ui.get('#settings-save');
      const detail = ui.get('#settings-save-detail');
      const title = ui.get('#settings-save-title');
      const note = ui.get('#patron-login-note');
      const status = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
      let retry;
      ui.setApi(({ pathname, parsed }) => {
        if (pathname.endsWith('/settings/reset')) return response(409, { code: 'stale_version' });
        if (pathname.endsWith('/patron-codes')) return response(503, { message: lookupError });
        if (pathname.endsWith('/settings') && parsed.searchParams.get('orgId') === '2') {
          if (retry) return retry.promise;
          return response(503, { message: firstError });
        }
      });

      ui.edit('#patron-login-note', draft);
      ui.allowDiscard();
      ui.get('#settings-reset-trigger').click();
      ui.get('#settings-reset').click();
      await until(() => title.textContent === 'Conflict; edits retained' && !ui.get('#settings-form').inert, 'Reset conflict settled');
      discard.click();
      await until(() => status().every(message => message === firstError) && !reload.disabled, 'Discard recovery failed');
      const failedDetail = detail.textContent;
      assert.ok(failedDetail.includes(firstError));
      assert.match(failedDetail, /discard changes and reload/i);
      ui.get('#patron-code-retry').click();
      await until(() => status().every(message => message === lookupError), 'unrelated lookup failed');
      assert.equal(detail.textContent, failedDetail, 'The footer retains the failed recovery while the lookup announces its own error.');
      assert.equal(note.value, draft);
      assert.equal(save.disabled, true);

      if (exit === 'scope change') {
        const select = ui.get('#settings-scope');
        select.value = '3';
        select.dispatchEvent(new ui.dom.window.Event('change'));
        await until(() => ui.params().get('settingsScope') === '3', 'Library B is accepted');
        assert.equal(ui.get('.settings-save-bar').hidden, true);
        ui.edit('#patron-login-note', 'Library B draft');
        assert.equal(detail.textContent, '');
        assert.deepEqual(status(), [lookupError, lookupError], 'Scope retirement preserves the newer lookup announcement.');
        return;
      }

      retry = Promise.withResolvers();
      reload.click();
      await until(() => reload.disabled && status().every(message => message === 'Loading settings...'), 'Reload supersedes failed Discard');
      assert.doesNotMatch(detail.textContent, /could not be read|discard changes/i);
      retry.resolve(response(503, { message: nextError }));
      await until(() => status().every(message => message === nextError) && !reload.disabled, 'Retry failure settled');
      assert.ok(detail.textContent.includes(nextError), 'A failed Reload owns its current recovery detail.');
      assert.ok(!detail.textContent.includes(firstError));
      assert.equal(note.value, draft);
      assert.equal(save.disabled, true);

      retry = Promise.withResolvers();
      reload.click();
      await until(() => reload.disabled, 'Successful recovery is pending');
      retry.resolve(response(200, { ...settingsSnapshot('2'), version: 'recovered' }));
      await until(() => ui.get('#settings-version').value === 'recovered' && !reload.disabled, 'Recovery is accepted');
      assert.deepEqual(status(), ['', '']);
      assert.equal(note.value, 'Saved login note');
      assert.equal(ui.get('.settings-save-bar').hidden, true);
      ui.edit('#patron-login-note', 'New draft after recovery');
      assert.equal(detail.textContent, '');
      assert.equal(save.disabled, false);
    }, { api: ({ pathname }) => pathname.endsWith('/patron-codes') ? response(503, { message: 'Codes unavailable' }) : undefined }));
}

for (const failure of ['local validation', 'native validation', 'server rejection']) {
  test('Settings feedback ownership keeps ' + failure + ' through an unrelated lookup until the draft changes', () => {
    const snapshot = settingsSnapshot('system');
    snapshot.stored.configuredSystem.workflow.commonAuthorsEnabled = true;
    setSavedCreators(snapshot);
    const native = failure === 'native validation';
    const rejected = failure === 'server rejection';
    const rejection = 'That creator is unavailable.';
    const lookup = 'Could not load patron codes.';
    let writes = 0;
    return fixture('?stage=settings&settingsScope=system#settings-workflow', async ui => {
      const editor = native ? '#email-from-address' : '#common-creators-editor input[data-domain-editable]';
      const saved = ui.get(editor).value;
      const save = ui.get('#settings-save');
      const detail = ui.get('#settings-save-detail');
      const status = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
      ui.edit(editor, native ? 'invalid sender' : rejected ? 'Rejected creator' : '');
      save.focus();
      save.click();
      await until(() => status().every(text => text) && !save.disabled, 'The draft can be corrected or retried');
      const [error] = status();
      if (native) assert.match(error, /Correct From email address/);
      else assert.equal(error, rejected ? rejection : 'Remove or complete blank creator rows before saving.');
      assert.deepEqual(status(), [error, error]);
      assert.equal(detail.textContent, error);
      ui.get('#patron-code-retry').click();
      await until(() => status().every(text => text === lookup), 'The unrelated lookup announces its own failure');
      assert.equal(detail.textContent, error, 'The current draft keeps its correction');
      ui.edit(editor, saved);
      assert.equal(ui.get('.settings-save-bar').hidden, true);
      ui.edit('#patron-login-note', 'Another draft');
      assert.equal(detail.textContent, '');
      assert.deepEqual(status(), [lookup, lookup]);
      assert.equal(writes, rejected ? 1 : 0);
    }, { api: ({ pathname, init }) => {
      if (pathname.endsWith('/patron-codes')) return response(503, { message: lookup });
      if (!pathname.endsWith('/settings')) return;
      if (init.method !== 'POST') return response(200, snapshot);
      writes++;
      return response(400, { code: 'settings_invalid', message: rejection });
    } });
  });
}

for (const transition of ['restored Days', 'unchanged restored Days', 'automatic Clear uncheck', 'add row', 'remove row', 'same-value inheritance reset']) {
  test('Settings feedback after ' + transition, () => {
    const scope = transition === 'same-value inheritance reset' ? '2' : 'system';
    const snapshot = settingsSnapshot(scope);
    const system = snapshot.stored.configuredSystem;
    system.workflow = { commonAuthorsEnabled: true, outstandingTimeoutEnabled: true, outstandingTimeoutDays: 7 };
    setSavedCreators(snapshot);
    if (scope === '2') snapshot.stored.libraryOverride.patron.loginNote = system.patron.loginNote;
    const rejection = 'Changes rejected.';
    return fixture('?stage=settings&settingsScope=' + scope + '#settings-workflow', async ui => {
      const feedback = () => ['#settings-message', '#settings-save-detail', '#app-status'].map(id => ui.get(id).textContent);
      const save = ui.get('#settings-save');
      const days = ui.get('#outstanding-timeout-days');
      const enabled = ui.get('#outstanding-timeout-enabled');
      const clear = ui.get('#email-clear-postmark-token');
      const note = ui.get('#patron-login-note');
      ui.allowDiscard();
      ui.edit('#patron-suggestion-form-note', 'Keep this draft dirty');
      if (transition.endsWith('restored Days')) {
        ui.edit('#outstanding-timeout-days', '0');
        assert.equal(days.validity.valid, false);
        enabled.click();
        enabled.click();
        assert.equal(days.value, '7');
        assert.equal(days.disabled, false);
      } else if (transition === 'automatic Clear uncheck') {
        clear.click();
        assert.equal(clear.checked, true);
        ui.edit('#email-postmark-token', 'synthetic');
        assert.equal(clear.checked, false);
      }
      save.click();
      await until(() => feedback().every(text => text === rejection) && !save.disabled, 'Rejected editable draft');
      if (transition === 'unchanged restored Days') {
        for (const type of ['input', 'change']) {
          days.dispatchEvent(new ui.dom.window.Event(type, { bubbles: true }));
          assert.deepEqual(feedback(), [rejection, rejection, rejection], type);
        }
        return;
      }
      if (transition === 'restored Days') ui.edit('#outstanding-timeout-days', '0');
      if (transition === 'automatic Clear uncheck') clear.click();
      if (transition === 'add row') ui.get('#add-common-creator').click();
      if (transition === 'remove row') ui.get('#common-creators-editor [data-row-action="delete"]').click();
      if (scope === '2') {
        ui.get('[data-setting-key="loginNote"] .settings-use-system').click();
        assert.equal(note.value, 'Saved login note');
        assert.match(ui.get('#app-status').textContent, /System value is pending/);
      }
      assert.deepEqual(feedback().map(text => text.includes(rejection)), [false, false, false]);
      assert.equal(save.disabled, false);
    }, { api: ({ pathname, init }) => pathname.endsWith('/settings')
      ? init.method === 'POST' ? response(400, { code: 'settings_invalid', message: rejection }) : response(200, snapshot) : undefined });
  });
}

for (const clear of [true, false]) {
  test('Settings feedback after population ' + (clear ? 'retires on clearing an untouched field' : 'survives unchanged events'), () =>
    fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
      const rejection = 'Form note rejected.';
      const save = ui.get('#settings-save');
      const note = ui.get('#patron-login-note');
      const feedback = () => ['#settings-message', '#settings-save-detail', '#app-status'].map(selector => ui.get(selector).textContent);
      ui.setApi(({ pathname, init }) => pathname.endsWith('/settings') && init.method === 'POST'
        ? response(400, { code: 'settings_invalid', message: rejection }) : undefined);
      ui.edit('#patron-suggestion-form-note', 'Rejected draft');
      save.click();
      await until(() => feedback().every(text => text === rejection) && !save.disabled, 'Rejected editable draft');
      assert.equal(note.value, 'Saved login note');
      if (clear) {
        ui.edit('#patron-login-note', '');
        assert.deepEqual(feedback(), ['', '', '']);
        assert.equal(save.disabled, false);
      } else {
        for (const type of ['input', 'change']) {
          note.dispatchEvent(new ui.dom.window.Event(type, { bubbles: true }));
          assert.deepEqual(feedback(), [rejection, rejection, rejection], type);
        }
      }
    }));
}

test('Settings feedback ownership retires a server rejection on revert before another draft', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const rejection = 'Login note rejected.';
    const save = ui.get('#settings-save');
    const note = '#patron-login-note';
    const saved = ui.get(note).value;
    ui.setApi(({ pathname, init }) => pathname.endsWith('/settings') && init.method === 'POST'
      ? response(400, { code: 'settings_invalid', message: rejection }) : undefined);
    ui.edit(note, 'Rejected login note');
    save.focus();
    save.click();
    await until(() => ui.get('#settings-save-detail').textContent === rejection && !save.disabled, 'Rejected editable draft');
    ui.edit(note, saved);
    assert.equal(ui.get('.settings-save-bar').hidden, true);
    ui.edit('#patron-suggestion-form-note', 'New form note');
    assert.equal(ui.get('.settings-save-bar').hidden, false);
    for (const selector of ['#settings-save-detail', '#settings-message', '#app-status']) {
      assert.equal(ui.get(selector).textContent, '', selector);
    }
  }));

for (const failedDiscard of [false, true]) {
  test('Settings feedback ownership retires payload validation with its draft (failed Discard: ' + failedDiscard + ')', () => {
    const scope = failedDiscard ? '2' : 'system';
    const snapshot = settingsSnapshot(scope);
    setSavedCreators(snapshot);
    const error = 'Remove or complete blank creator rows before saving.';
    const recovery = 'Discard could not reload Library A.';
    const newerNotice = 'Choose an image before saving the logo.';
    let writes = 0, rejectRead = false;
    return fixture('?stage=settings&settingsScope=' + scope + '#settings-workflow', async ui => {
      const creator = '#common-creators-editor input[data-domain-editable]';
      const save = ui.get('#settings-save');
      const detail = ui.get('#settings-save-detail');
      const footer = ui.get('.settings-save-bar');
      const status = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
      ui.allowDiscard();

      if (failedDiscard) {
        ui.edit('#patron-login-note', 'Draft retained by failed Discard');
        rejectRead = true;
        ui.get('#settings-discard').click();
        await until(() => status().every(message => message === recovery) && !ui.get('#settings-refresh').disabled, 'Discard recovery failed');
        rejectRead = false;
      }
      ui.edit(creator, '');
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) {
          ui.get('#save-branding-logo').click();
          await until(() => status().every(message => message === newerNotice), 'A newer unrelated announcement replaces validation.');
        }
        save.click();
        await until(() => status().every(message => message === error), 'Save validates the current draft');
        assert.ok(detail.textContent.includes(error));
        assert.equal(writes, 0);
      }
      if (failedDiscard) {
        assert.ok(detail.textContent.includes(recovery), 'Local validation preserves the failed recovery.');
        ui.get('#save-branding-logo').click();
        await until(() => status().every(message => message === newerNotice), 'Newer notice is present before correction.');
      } else {
        ui.get('#settings-nav-staff').click();
        await until(() => ui.get('[aria-label="Display name for Roster reader"]'), 'Staff roster mounts its own editor.');
        assert.equal(detail.textContent, error, 'Mounting a roster editor leaves the invalid Settings draft unchanged.');
        ui.edit('[aria-label="Display name for Roster reader"]', 'Edited name');
        assert.equal(detail.textContent, error, 'Roster edits do not change the Settings draft.');
        ui.edit('[aria-label="Display name for Roster reader"]', 'Roster reader');
        ui.get('#settings-nav-workflow').click();
        ui.edit('#promotion-toms-search', 'book');
        assert.equal(detail.textContent, error, 'Picker searches do not change the Settings draft.');
        ui.get(creator).dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
        assert.deepEqual(status(), [error, error], 'An unchanged value does not retire its validation.');
      }

      ui.edit(creator, 'Saved creator');
      if (failedDiscard) {
        assert.deepEqual(status(), [newerNotice, newerNotice], 'Retiring validation preserves the newer announcement.');
        assert.ok(detail.textContent.includes(recovery));
      } else {
        assert.equal(footer.hidden, true);
        ui.edit('#patron-login-note', 'Unrelated login note draft');
        assert.equal(footer.hidden, false);
        assert.equal(detail.textContent, '', 'The new draft does not revive the Creator validation error.');
        assert.deepEqual(status(), ['', '']);
      }
      assert.ok(!detail.textContent.includes(error));
      assert.equal(save.disabled, false);
      save.click();
      await until(() => status().every(message => message === 'Settings saved.') && footer.hidden, 'Corrected draft saved and refreshed');
      assert.equal(writes, 1);
      assert.equal(detail.textContent, '');
    }, { api: ({ pathname, init }) => {
      if (pathname.endsWith('/users')) return response(200, { data: { canAssignSuperAdmin: true, users: [
        { id: '42', displayName: 'Roster reader', userPrincipalName: 'reader@example.org', notificationEmail: null, role: 'staff', organizationId: 2,
          active: true, version: 'roster-v1' }
      ] } });
      if (!pathname.endsWith('/settings')) return;
      if (init.method === 'POST') {
        writes++;
        return response(200, { code: 'saved', data: { orgId: scope, version: 'saved-v2' } });
      }
      return rejectRead ? response(503, { message: recovery }) : response(200, { ...snapshot, version: writes ? 'saved-v2' : snapshot.version });
    } });
  });
}

test('Settings operation recovery directs a clean System form to Reload after failed Discard', () =>
  fixture('?stage=settings&settingsScope=system#settings-patron', async ui => {
    const error = 'System settings could not be read';
    const note = ui.get('#patron-login-note');
    const saved = note.value;
    const footer = ui.get('.settings-save-bar');
    const discard = ui.get('#settings-discard');
    const reload = ui.get('#settings-refresh');
    const detail = ui.get('#settings-save-detail');
    const status = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/settings')) return response(503, { message: error });
    });

    ui.edit('#patron-login-note', 'System draft');
    ui.allowDiscard();
    discard.click();
    await until(() => status().every(message => message === error) && !reload.disabled, 'Discard read has failed');
    assert.equal(discard.hidden, false);
    assert.equal(detail.textContent, error + ' Try Discard changes again.');
    assert.equal(note.value, 'System draft');

    ui.edit('#patron-login-note', saved);
    assert.equal(discard.hidden, true);
    assert.equal(footer.hidden, false);
    assert.equal(reload.disabled, false);
    assert.match(detail.textContent, /Reload settings before saving/);
    assert.doesNotMatch(detail.textContent, /Discard changes/);
    assert.deepEqual(status(), [error, error], 'The failed read is still explained.');

    ui.setApi(null);
    reload.click();
    await until(() => !reload.disabled && footer.hidden, 'Reload recovers the accepted Settings');
    assert.deepEqual(status(), ['', '']);
    assert.equal(detail.textContent, '');
    assert.equal(note.value, saved);
  }));

test('completed Settings Discard feedback follows the accepted library', () =>
  fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
    const scope = ui.get('#settings-scope');
    const settingsScope = () => ui.params().get('settingsScope');
    const messages = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
    const success = 'Settings changes discarded.';
    const failure = 'Library B settings unavailable';
    const unrelatedFailure = 'Choose an image before saving the logo.';
    let targetRead;
    ui.setApi(({ pathname, parsed }) => {
      if (!pathname.endsWith('/settings')) return;
      const requested = parsed.searchParams.get('orgId');
      if (requested === '3') {
        targetRead = Promise.withResolvers();
        return targetRead.promise;
      }
    });
    const selectScope = value => {
      scope.value = value;
      scope.dispatchEvent(new ui.dom.window.Event('change'));
    };
    const discard = async () => {
      ui.edit('#patron-login-note', 'A Library A draft');
      ui.allowDiscard();
      ui.get('#settings-discard').click();
      await until(() => messages().every(message => message === success), 'Discard announces completion in both locations');
      assert.equal(ui.get('.settings-save-bar').hidden, true);
    };
    const requestLibraryB = async message => {
      targetRead = null;
      selectScope('3');
      await until(() => targetRead, 'Library B read is pending');
      assert.equal(settingsScope(), '2');
      assert.deepEqual(messages(), [message, message]);
    };

    await discard();
    await requestLibraryB(success);
    targetRead.reject(new ui.dom.window.DOMException('Scope read cancelled', 'AbortError'));
    await settle();
    assert.equal(settingsScope(), '2');
    assert.deepEqual(messages(), [success, success], 'A cancelled scope read preserves the accepted scope feedback.');

    await requestLibraryB(success);
    targetRead.resolve(response(503, { message: failure }));
    await until(() => messages().every(message => message === failure), 'failed transition publishes its error');
    assert.equal(settingsScope(), '2');
    await requestLibraryB(failure);
    targetRead.reject(new ui.dom.window.DOMException('Scope read cancelled', 'AbortError'));
    await settle();
    assert.deepEqual(messages(), [failure, failure], 'Cancelling a retry leaves its unresolved error visible.');
    await requestLibraryB(failure);
    targetRead.resolve(response(200, settingsSnapshot('3')));
    await until(() => settingsScope() === '3', 'Library B is accepted');
    assert.deepEqual(messages(), ['', ''], 'Successful scope retry retires its prior failure in both locations.');

    selectScope('2');
    await until(() => settingsScope() === '2', 'Library A is ready for a new attempt');
    await requestLibraryB('');
    targetRead.resolve(response(503, { message: failure }));
    await until(() => messages().every(message => message === failure), 'second transition failure is visible');
    selectScope('system');
    await until(() => scope.value === 'system', 'System is accepted after the failed library read');
    assert.deepEqual(messages(), ['', ''], 'Accepting a different destination also retires the scope error.');

    selectScope('2');
    await until(() => settingsScope() === '2', 'Library A is accepted again');
    await requestLibraryB('');
    targetRead.resolve(response(503, { message: failure }));
    await until(() => messages().every(message => message === failure), 'transition failure is visible before a newer notice');
    await requestLibraryB(failure);
    ui.get('#save-branding-logo').click();
    await until(() => messages().every(message => message === unrelatedFailure), 'a newer logo notice replaces the scope error');
    targetRead.resolve(response(200, settingsSnapshot('3')));
    await until(() => settingsScope() === '3', 'Library B is accepted after the unrelated error');
    assert.deepEqual(messages(), [unrelatedFailure, unrelatedFailure], 'Scope cleanup preserves newer feedback.');

    selectScope('2');
    await until(() => settingsScope() === '2', 'Library A is accepted again');
    await discard();
    await requestLibraryB(success);
    targetRead.resolve(response(200, settingsSnapshot('3')));
    await until(() => settingsScope() === '3', 'Library B is accepted after Discard');
    assert.deepEqual(messages(), ['', ''], 'Both status locations retire the previous library Discard success.');
  }));

for (const [operation, selector, message] of [
  ['Save', '#settings-save', 'Library Two rejected the login note'],
  ['Discard', '#settings-discard', 'Settings changes discarded.'],
  ['Reload', '#settings-refresh', 'Library Two settings could not be loaded'],
  ['Reset', '#settings-reset', 'Inherited overrides reset.']
]) {
  for (const newerNotice of [false, true]) {
    test(`Settings operation feedback follows the accepted scope for ${operation} (newer notice: ${newerNotice})`, () =>
      fixture('?stage=settings&settingsScope=2#settings-patron', async ui => {
        const status = () => ['#settings-message', '#app-status'].map(selector => ui.get(selector).textContent);
        const detail = ui.get('#settings-save-detail');
        const unrelated = 'Choose an image before saving the logo.';
        const action = ui.get(selector);
        let targetRead;
        ui.setApi(({ pathname, init, parsed }) => {
          if (pathname.endsWith('/settings/reset')) return response(200, { code: 'reset', data: { orgId: '2', version: 'reset-v2' } });
          if (!pathname.endsWith('/settings')) return;
          if (init.method === 'POST') return response(400, { code: 'settings_invalid', message });
          if (parsed.searchParams.get('orgId') === 'system') {
            targetRead = Promise.withResolvers();
            return targetRead.promise;
          }
          if (operation === 'Reload') return response(503, { message });
        });

        if (operation === 'Save' || operation === 'Discard') ui.edit('#patron-login-note', 'Library Two draft');
        ui.allowDiscard();
        if (operation === 'Reset') ui.get('#settings-reset-trigger').click();
        action.focus();
        action.click();
        await until(() => status().every(text => text === message) && !ui.get('#settings-refresh').disabled,
          'Operation feedback is present in both status locations');
        assert.equal(detail.textContent, operation === 'Save' ? message : '');

        const scope = ui.get('#settings-scope');
        scope.value = 'system';
        scope.dispatchEvent(new ui.dom.window.Event('change'));
        await until(() => targetRead, 'System read stays pending');
        assert.equal(ui.params().get('settingsScope'), '2');
        assert.deepEqual(status(), [message, message]);
        if (newerNotice) {
          ui.get('#save-branding-logo').click();
          await until(() => status().every(text => text === unrelated), 'A newer unrelated notice is announced');
        }
        targetRead.resolve(response(200, settingsSnapshot('system')));
        await until(() => ui.params().get('settingsScope') === 'system', 'System is accepted');
        assert.equal(ui.get('.settings-save-bar').hidden, true);
        ui.edit('#patron-login-note', 'New System draft');
        const expected = newerNotice ? unrelated : '';
        assert.deepEqual(status(), [expected, expected]);
        assert.equal(detail.textContent, '', 'Prior operation feedback cannot reappear in a new scope’s footer');
      }));
  }
}

test('a Settings draft created during session preflight cancels the test email', () =>
  fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
    const send = ui.get('#settings-email-test [data-email-test="send"]');
    await until(() => !send.disabled, 'saved test is ready');
    let release, posts = 0;
    ui.setApi(async ({ pathname, init, parsed }) => {
      if (pathname.endsWith('/session') && !release) await new Promise(resolve => { release = resolve; });
      if (pathname.endsWith('/email-operations/test') && init.method === 'POST') {
        posts++;
        return response(200, { code: 'suppressed', data: { id: '71', operationId: parsed.searchParams.get('operationId'), code: 'mail_not_configured',
          dispatchDelayed: false, version: 'AAAAAAAAAAE=' } });
      }
    });
    const savedName = ui.get('#email-from-name').value;
    send.click();
    await until(() => release, 'session check started');
    ui.edit('#email-from-name', 'Draft sender');
    release();
    await until(() => /The test was not queued/.test(ui.get('#settings-email-test').textContent), 'preflight cancels the send');
    assert.equal(posts, 0);
    assert.equal(send.disabled, true);
    assert.equal(ui.get('#email-from-name').value, 'Draft sender');
    ui.edit('#email-from-name', savedName);
    await until(() => !send.disabled, 'the clean saved context can send again');
    send.click();
    await until(() => posts === 1, 'one fresh test POST');
  }, { staff: { tenantId: 'preflight-tenant', authenticationEmail: 'preflight@example.org' } }));

for (const settingsScope of ['system', '2']) {
  test(`email operations navigation protects drafts and recovers the original ${settingsScope} test identity`, () =>
    fixture(`?stage=settings&settingsScope=${settingsScope}#settings-smtp`, async ui => {
      const link = ui.get('#settings-email-test [data-email-test="operations"]');
      assert.equal(link.hidden, false, 'the link is available before any test');
      assert.equal(ui.get('#settings-email-test [data-email-test="refresh"]'), null);
      assert.equal(ui.get('#settings-email-test [data-email-test="retire"]'), null);
      const organizationId = settingsScope === 'system' ? 1 : 2;
      const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      const key = `asap.staff.email-test.${encodeURIComponent(actorKey(ui.readStaff()))}.${organizationId}`;
      ui.dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, pending: true, id: null }));
      ui.setApi(({ pathname, parsed }) => {
        if (pathname.endsWith('/email-operations/test')) {
          assert.equal(parsed.searchParams.get('operationId'), operationId);
          assert.equal(parsed.searchParams.get('organizationId'), String(organizationId));
          return response(200, { code: 'ok', data: { id: '9007199254740993', organizationId, operationId,
            status: 'failed', lastErrorCode: 'provider_timeout', deliveryClass: 'operational_test', deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } });
        }
      });
      if (settingsScope !== 'system') {

      }
      ui.edit('#email-from-name', 'Unsaved sender');
      link.click(); await settle();
      assert.equal(ui.get('#settings-view').hidden, false, 'declining departure preserves Settings');
      assert.equal(ui.get('#email-from-name').value, 'Unsaved sender');
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      ui.allowDiscard(); link.click();
      await until(() => ui.get('#operations-view').hidden === false &&
        ui.dom.window.document.activeElement === ui.get('#email-operations-table'), 'scoped email log receives focus');
      assert.equal(ui.get('#operations-scope').value, 'all', 'Email navigation preserves independent workflow Run scope');
      assert.equal(ui.get('#email-view-scope').value, settingsScope === 'system' ? 'system' : '2');
      assert.equal(ui.get('#email-test-scope').value, String(organizationId));
      assert.equal(ui.get('#operations-email-panel').hidden, false);
      assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(key)).id, '9007199254740993');
      assert.equal(ui.get('#send-test-email').disabled, true, 'an unknown original outcome still blocks a new test after navigation');
      const list = ui.calls.filter(call => new URL(call.url, 'https://localhost').pathname.endsWith('/email-operations')).at(-1);
      assert.equal(new URL(list.url, 'https://localhost').searchParams.get('scope'), settingsScope === 'system' ? 'system' : '2');
      assert.equal(ui.calls.filter(postedCommand).length, 0, 'navigation never silently saves or resends');
    }));
}
test('request email activity uses guarded reference navigation and preserves the saved test recovery scope', () => {
  const staff = { id: '20', role: 'super_admin', organizationId: 1, tenantId: 'activity-navigation-tenant',
    authenticationEmail: 'activity-navigation@example.org' };
  const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
  const reference = '9007199254740993';
  const scope = '3';
  const storageKey = `asap.staff.email-test.${encodeURIComponent(actorKey(staff))}.${scope}`;
  const stored = { storageKey, operationId, id: reference, pending: true, status: 'failed', version: 'AAAAAAAAAAE=' };
  const activity = [{ id: '9223372036854775807', source: 'email_event', eventType: 'email', actorType: 'system',
    message: 'Suppressed; no email sent', created: '2026-10-23T12:00:00.1234567Z',
    email: { operationReference: reference, messageKind: 'confirmation', messageType: 'Patron confirmation',
      outcome: 'suppressed', outcomeLabel: 'Suppressed; no email sent', reason: 'Recipient domain not allowed',
      intendedRecipient: 'patron@example.org', deliveryMode: 'unknown', isRecordedSummary: false,
      timestampKind: 'suppressed', operationsScope: '2' } }];
  return fixture(`?stage=operations&opSection=email&emailScope=2&emailTestScope=${scope}`, async ui => {
    require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, () => null);
    await until(() => !ui.get('#operations-view').hidden && ui.get('#email-test-scope').value === scope,
      'the saved test context is selected in Operations');
    const originalRecord = ui.dom.window.sessionStorage.getItem(storageKey);
    assert.equal(JSON.parse(originalRecord).operationId, operationId);
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden && ui.get(`#request-grid a[data-request-id="${id}"]`),
      'the request queue is ready');
    ui.get(`#request-grid a[data-request-id="${id}"]`).click();
    await until(() => ui.get('#request-dialog').open, `request detail is open: ${ui.get('#app-status').textContent}`);
    assert.ok(ui.get(`#request-${id}-activity-tab`), `Activity tab exists after detail load: ${ui.get('#app-status').textContent}`);
    const activityTab = ui.get(`#request-${id}-activity-tab`);
    const notes = ui.get('.edit-form textarea[maxlength="10000"]');
    ui.edit('.edit-form textarea[maxlength="10000"]', 'Unsaved request note draft');
    assert.equal(protectedUnload(ui), true, 'The request Notes field owns a real unsaved draft.');
    activityTab.click();
    ui.get('.request-activity-group > summary').click();
    ui.get('.request-email-operation > summary').click();
    const link = ui.get(`[aria-label="Open email operation ${reference}"]`);
    assert.ok(link);
    assert.equal(link.closest('details:not([open])'), null);
    link.focus(); link.click();
    await until(() => ui.get('#confirmation-dialog .secondary-button'), 'dirty request departure asks for consent');
    const keepEditing = ui.get('#confirmation-dialog .secondary-button');
    assert.equal(keepEditing.textContent, 'Keep editing');
    keepEditing.click(); await settle();
    assert.equal(ui.get('#request-dialog').open, true);
    assert.equal(activityTab.getAttribute('aria-selected'), 'true', 'Cancel preserves the selected Activity tab.');
    assert.equal(link.closest('details:not([open])'), null, 'Cancel leaves the reference reachable.');
    assert.equal(notes.value, 'Unsaved request note draft', 'Cancel retains the editable Notes draft.');
    assert.equal(ui.dom.window.document.activeElement, link, 'Cancel restores focus to the reference action.');
    assert.equal(ui.get('#operations-view').hidden, true);
    assert.equal(ui.calls.filter(call => new URL(call.url, 'https://localhost').pathname.endsWith('/email-operations') &&
      new URL(call.url, 'https://localhost').searchParams.has('reference')).length, 0,
    'Cancel stops before the exact Operations history read.');
    assert.equal(ui.dom.window.sessionStorage.getItem(storageKey), originalRecord,
      'Cancel leaves the saved unresolved recovery record unchanged.');

    ui.allowDiscard(); link.focus(); link.click();
    await until(() => ui.get('#confirmation-dialog .danger-button'), 'accepted discard awaits the user decision');
    ui.get('#confirmation-dialog .danger-button').click();
    await until(() => !ui.get('#operations-view').hidden && ui.dom.window.document.activeElement === ui.get('#email-operations-table'),
      'accepted discard opens the exact Operations destination and focuses its stable table');
    assert.equal(ui.get('#request-dialog').open, false, 'The request closes only after accepted departure.');
    assert.equal(ui.get('#email-view-scope').value, '2');
    assert.equal(ui.get('#email-test-scope').value, scope, 'Reference navigation preserves Test settings scope.');
    assert.equal(ui.get('#email-reference-value').textContent, `Showing exact email operation ${reference}.`);
    const listRead = ui.calls.filter(call => new URL(call.url, 'https://localhost').pathname.endsWith('/email-operations') &&
      new URL(call.url, 'https://localhost').searchParams.has('reference')).at(-1);
    assert.equal(new URL(listRead.url, 'https://localhost').searchParams.get('reference'), reference);
    assert.equal(new URL(listRead.url, 'https://localhost').searchParams.get('scope'), '2');
    assert.equal(ui.get('#email-operations-table').textContent.includes(reference), true);
    assert.equal(ui.dom.window.sessionStorage.getItem(storageKey), originalRecord,
      'The exact history read does not mutate saved test recovery state.');
    assert.equal(ui.readRequest().notes, 'Saved note <b>text</b>. Email evidence belongs in Activity.',
      'Accepted discard leaves the persisted Notes value untouched.');
    assert.doesNotMatch(notes.value, /Suppressed; no email sent|patron@example\.org/,
      'Request email history never contaminates the editable Notes draft.');
    assert.equal(ui.calls.filter(postedCommand).length, 0,
      'Neither Cancel nor accepted discard saves or sends the request draft.');
  }, { staff, request: { activity, notes: 'Saved note <b>text</b>. Email evidence belongs in Activity.' },
    storage: new Map([[storageKey, JSON.stringify(stored)]]), api: ({ pathname, parsed }) => {
      if (pathname.endsWith('/email-operations/test') && parsed.searchParams.get('operationId') === operationId) {
        return response(200, { code: 'ok', data: { id: reference, organizationId: Number(scope), operationId, status: 'failed',
          lastErrorCode: 'provider_timeout', deliveryClass: 'operational_test', deliveryMode: 'postmark',
          version: 'AAAAAAAAAAE=' } });
      }
      if (pathname.endsWith('/email-operations')) return response(200, { items: [{ id: reference, organizationId: 2,
        createdUtc: '2026-10-23T12:00:00.1234567Z', status: 'suppressed', deliveryClass: 'business_event',
        typeLabel: 'Business event', suppressionReason: 'recipient_domain_not_allowed', detailLabel: 'Recipient domain not allowed', canRetry: false,
        version: 'AAAAAAAAAAE=' }] });
    } });
});

// The browser can already be at A while the accepted Email view is still
// interactive. Keep both HTTP responses under test control, even after abort.
for (const [direction, outcome] of [
  ['control', 'back'], ['control', 'missing'], ['control', 'new selection'],
  ['control', 'scope change'], ['control', 'session change'], ['control section', 'back'],
  ['back', 'close'], ['back', 'back'], ['forward', 'close'], ['forward', 'back'],
  ['back', 'missing'], ['forward', 'missing'], ['back', 'cancel'], ['forward', 'cancel'],
  ['back', 'same request'], ['forward', 'new selection'], ['back', 'session change'],
  ['forward', 'scope change'], ['back', 'lost marker'], ['forward', 'pending edit']
]) {
  test('Email request origin during ' + direction + ' with ' + outcome, () => {
    const second = '9007199254740994', address = 'second@example.org';
    const staff = { id: '20', tenantId: 'email-origin', authenticationEmail: 'staff@example.org',
      role: outcome === 'scope change' ? 'super_admin' : 'admin', organizationId: outcome === 'scope change' ? 1 : 2 };
    const rows = Array.from({ length: 29 }, (_, i) => ({
      id: String(59 - i), requestId: [26, 28].includes(i) ? id : second,
      intendedRecipient: i === 28 ? 'first@example.org' : address, recipientRestricted: false,
      organizationId: 2, scopeName: 'Library A', status: 'failed', canRetry: true, deliveryClass: 'business_event',
      typeLabel: 'Business event', notificationLabel: 'Patron confirmation', recipientAddressKind: null,
      lastErrorCode: 'mail_not_configured', detailLabel: 'Email transport not configured',
      detailLabels: ['Email transport not configured'], suppressionReason: null, sentUtc: null,
      deliveryMode: 'unknown', attemptCount: 1, createdUtc: '2026-11-01T06:30:00.1234567Z',
      version: Buffer.from([0, 0, 0, 0, 0, 0, 0, i + 1]).toString('base64'), organizationVersion: 'AAAAAAAAACI='
    }));
    const activity = [{ id: '57', source: 'email_event', eventType: 'email', actorType: 'system',
      message: 'Failed before sending', created: '2026-11-01T06:31:00.1234567Z',
      email: { operationReference: '31', messageKind: 'confirmation', messageType: 'Patron confirmation',
        outcome: 'failed_no_send', outcomeLabel: 'Failed before sending', reason: 'Email transport not configured',
        intendedRecipient: 'first@example.org', deliveryMode: 'unknown', isRecordedSummary: false,
        timestampKind: 'transition', operationsScope: '2' } }];
    const gates = new Map();
    function hold(target) {
      const gate = Promise.withResolvers();
      gates.set(target, gate);
      return gate;
    }
    async function api({ pathname, parsed, init, url, request }) {
      const other = { ...request, id: second, title: 'Second title', activity: [] };
      if (pathname.endsWith('/title-requests/queue')) return response(200, { items: [request, other],
        scope: parsed.searchParams.get('scope'), organizations: defaultOrganizations.filter(item => item.organizationCodeId === 2) });
      const target = pathname.split('/').at(-1);
      if ([id, second].includes(target) && pathname.endsWith('/title-requests/' + target)) {
        const gate = gates.get(target);
        if (gate) {
          gates.delete(target);
          gate.signal = init.signal;
          if (await gate.promise === 404) return response(404, {});
        }
        return response(200, target === id ? request : other);
      }
      if (pathname.endsWith('/email-operations') || pathname.endsWith('/email-operations/search')) {
        const reference = parsed.searchParams.get('reference'), page = Number(parsed.searchParams.get('page'));
        const term = init.method === 'POST' && JSON.parse(init.body).search;
        const matches = rows.filter(row => (!reference || reference === row.id) && (!term || term === row.intendedRecipient) &&
          ['all', '2'].includes(parsed.searchParams.get('scope')));
        const data = { count: matches.length, items: matches.slice((page - 1) * 25, page * 25), libraries: [{ id: 2, name: 'Library A' }] };
        return response(200, term ? emailHistoryPage(data, url) : data);
      }
      if (pathname.endsWith('/detail')) {
        const operation = rows.find(row => row.id === pathname.split('/').at(-2));
        return response(200, { operation, subject: 'Recorded', preview: 'Message ' + operation.id,
          fromAddress: 'sender@example.org', fromName: null, lastAttemptUtc: '2026-11-01T06:31:00.1234567Z',
          nextAttemptUtc: null, suppressedUtc: null, deliveredUtc: null, providerMessageId: null, incompleteHistory: false });
      }
    }
    const nativeController = global.AbortController;
    return fixture('?stage=suggestion&scope=2&request=' + id, async ui => {
      const { get, dom } = ui, { history, location, document } = dom.window;
      // The real request handoff combines the Email and title signals in the same DOM realm.
      global.AbortController = dom.window.AbortController;
      const position = () => ({ url: location.pathname + location.search, index: history.state?.asapStaff?.index });
      const reference = value => get('[data-email-reference="' + value + '"]');
      const panel = async value => {
        reference(value).focus(); reference(value).click();
        await until(() => get('#email-detail-content a'), 'linked request available');
        assert.match(get('#email-detail-content').textContent, new RegExp('Message ' + value));
        const link = get('#email-detail-content a');
        link.focus();
        return link;
      };
      const ready = () => !get('#operations-view').hidden && !get('#email-operations-table').hasAttribute('aria-busy');
      const checkPage = () => {
        assert.ok(ready());
        assert.equal(get('#operations-email-panel').hidden, false);
        assert.equal(get('#email-status').value, 'failed');
        assert.equal(get('#email-search').value, address);
        assert.equal(get('#email-view-scope').value, '2');
        assert.equal(get('#email-count').textContent, '28 matching operations');
        assert.match(get('#email-page').textContent, /26–28 of 28 · Page 2/);
        assert.equal(get('#email-history-status').textContent, '');
        assert.deepEqual([...document.querySelectorAll('[data-email-reference]')].map(node => node.dataset.emailReference), ['34', '33', '32']);
        assert.deepEqual([...document.querySelectorAll('[data-email-retry-id]:enabled')].map(node => node.dataset.emailRetryId), ['34', '33', '32']);
      };
      await until(() => get('#request-dialog').open, 'A opened');
      get('#request-' + id + '-activity-tab').click();
      get('.request-activity-group > summary').click();
      get('.request-email-operation > summary').click();
      get('[aria-label="Open email operation 31"]').click();
      await until(() => ready() && reference('31'), 'exact operation from Activity');
      if (direction === 'forward') {
        (await panel('31')).click();
        await until(() => get('#request-dialog').open, 'A opened for Forward');
        get('#close-request').click();
        await until(() => ready() && reference('31'), 'Email restored before Forward');
      }
      get('#email-reference-clear').click();
      get('#email-status').value = 'failed';
      get('#email-status').dispatchEvent(new dom.window.Event('change'));
      ui.edit('#email-search', address);
      get('#email-filters').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
      await until(() => ready() && reference('59'), 'filtered first page');
      async function next() {
        get('#email-next').click();
        await until(() => ready() && reference('34'), 'filtered second page');
        checkPage();
      }
      if (outcome !== 'pending edit') await next();
      const source = position(), same = outcome === 'same request';
      const linkBefore = outcome === 'close' ? await panel('34') : null;
      const traversal = direction === 'control' ? null : hold(id);
      if (traversal) {
        if (direction === 'forward') history.forward();
        else history.back();
        await until(() => traversal.signal, 'provisional A read');
        assert.equal(ui.params().get('request'), id);
        if (outcome === 'pending edit') {
          await next();
          source.url = source.url.replace('emailPage=1', 'emailPage=2');
          assert.equal(ui.params().get('request'), id);
        }
        if (direction === 'control section') get('#operations-email-tab').click();
      }
      checkPage();
      if (outcome === 'lost marker') history.replaceState(null, '');
      const link = linkBefore || await panel(same ? '33' : '34');
      const target = same ? id : second, opening = hold(target);
      link.click();
      await until(() => opening.signal, 'explicit linked request read');
      const during = position();
      if (traversal) assert.ok(traversal.signal.aborted);
      assert.equal(link.getAttribute('aria-disabled'), 'true');
      assert.equal(document.activeElement, link);
      checkPage();
      if (outcome === 'session change') {
        ui.setStaff({ organizationId: 3 });
        opening.resolve();
        await until(() => get('#workspace').hidden, 'changed authorization retires the session');
        assert.equal(get('#email-search').value, '');
        assert.equal(reference('34'), null);
      } else if (['missing', 'cancel', 'new selection', 'scope change'].includes(outcome)) {
        if (outcome === 'missing') {
          opening.resolve(404);
          await until(() => get('#email-detail-status').textContent.includes('could not'), 'failed handoff');
          assert.equal(link.hasAttribute('aria-disabled'), false);
          assert.equal(document.activeElement, link);
        }
        get('#email-detail-close').click();
        assert.equal(document.activeElement, reference('34'));
        if (outcome !== 'missing') assert.ok(opening.signal.aborted);
        if (outcome === 'new selection') await panel('33');
        if (outcome === 'scope change') {
          get('#email-view-scope').value = 'system';
          get('#email-view-scope').dispatchEvent(new dom.window.Event('change'));
          await until(() => ready() && !reference('34'), 'replacement scope');
        }
        opening.resolve();
      } else {
        opening.resolve();
        await until(() => get('#request-dialog').open, 'explicit target opened');
        assert.equal(ui.params().get('request'), target);
        assert.equal(get('#email-search').value, '');
        assert.deepEqual(history.state.asapStaff.detailOrigin, { index: source.index, path: source.url });
        for (const action of [outcome, 'repeat']) {
          if (action === 'repeat') {
            history.forward();
            await until(() => get('#request-dialog').open, 'Forward to accepted target');
            assert.equal(ui.params().get('request'), target);
          }
          if (action === 'back' || action === 'repeat') history.back();
          else get('#close-request').click();
          await until(() => ready() && reference('34'), 'page two restored');
          assert.equal(document.activeElement, get('#operations-title'));
          assert.deepEqual(position(), source);
          checkPage();
        }
      }
      traversal?.resolve(direction === 'back' ? 404 : 200);
      await settle();
      assert.equal(get('#request-dialog').open, false);
      assert.deepEqual(during, source, 'an unaccepted request cannot own the handoff');
      if (outcome === 'scope change') {
        assert.equal(get('#email-view-scope').value, 'system');
        assert.equal(get('#email-count').textContent, '0 matching operations');
        assert.equal(ui.params().get('emailScope'), 'system');
      } else {
        assert.deepEqual(position(), source);
        if (outcome !== 'session change') checkPage();
      }
      if (outcome === 'new selection') {
        assert.equal(get('#email-detail-content a').textContent, 'Open request #' + id);
        assert.equal(document.activeElement, get('#email-detail-content a'));
      } else assert.equal(get('#email-detail').open, false);
      assert.doesNotMatch(JSON.stringify([location.href, history.state, dom.window.localStorage, dom.window.sessionStorage,
        ui.calls.map(call => call.url)]), /second@|second%40|emailSearch/);
      assert.deepEqual(ui.calls.filter(({ url, init }) => init.method !== 'GET' && !(init.method === 'POST' &&
        ['/api/asap/staff/title-requests/queue', '/api/asap/staff/email-operations/search'].includes(new URL(url, location.href).pathname))), []);
    }, { staff, request: { activity }, api }).finally(() => { global.AbortController = nativeController; });
  });
}

test('email operations navigation guards the original terminal test while Settings rechecks after departure', () =>
  fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
    const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(actorKey(ui.readStaff()))}.1`;
    ui.dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, pending: true, status: 'pending' }));
    let releaseList, finishSettingsRead, settingsReads = 0, phase = 'operations';
    const list = new Promise(resolve => { releaseList = resolve; });
    const settingsRead = new Promise(resolve => { finishSettingsRead = resolve; });
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith('/email-operations')) return list;
      if (pathname.endsWith(`/email-operations/${id}`)) {
        if (phase === 'settings') { settingsReads += 1; return settingsRead; }
        return response(200, { code: 'ok', data: { id, organizationId: 1, operationId,
          status: phase === 'recover' ? 'sent' : 'failed', lastErrorCode: phase === 'recover' ? null : 'mail_not_configured',
          sentUtc: phase === 'recover' ? '2026-11-01T06:01:00Z' : null,
          deliveryClass: 'operational_test', deliveryMode: 'postmark', version: phase === 'recover' ? 'AAAAAAAAAAM=' : 'AAAAAAAAAAE=' } });
      }
    });
    ui.get('#settings-email-test [data-email-test="operations"]').click();
    await until(() => !ui.get('#operations-view').hidden &&
      JSON.parse(ui.dom.window.sessionStorage.getItem(key)).pending === false &&
      /Checking the current test and email log/.test(ui.get('#operations-email-test [data-email-test="result"]').textContent),
    'Operations holds the email pair after accepting the older terminal result');
    phase = 'settings'; ui.get('[data-view="settings"]').click();
    await until(() => !ui.get('#settings-view').hidden && settingsReads > 0, 'Settings starts its own exact reconciliation');
    const send = ui.get('#settings-email-test [data-email-test="send"]');
    const feedback = ui.get('#settings-email-test [data-email-test="result"]');
    assert.equal(send.disabled, true, 'normal Operations departure cannot create a Send window in Settings');
    assert.equal(feedback.hidden, false); assert.match(feedback.textContent, /Checking the current test/);
    send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    finishSettingsRead(response(503, { message: 'Exact test lookup unavailable' }));
    await until(() => JSON.parse(ui.dom.window.sessionStorage.getItem(key)).unconfirmed === true, 'the failed Settings lookup retains recovery');
    assert.equal(send.disabled, true); assert.match(feedback.textContent, /outcome is unconfirmed.*Another test remains blocked/);
    releaseList(response(200, { items: [{ id, organizationId: 1, status: 'pending', deliveryClass: 'operational_test',
      deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', canRetry: false }] }));
    await settle();
    send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(key)).operationId, operationId);
    assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(key)).unconfirmed, true,
      'the departed Operations pair cannot release the current Settings guard');
    phase = 'recover'; ui.get('#settings-email-test [data-email-test="operations"]').click();
    await until(() => !ui.get('#operations-view').hidden && /Provider accepted/.test(ui.get('#email-operations-table').textContent),
      'a later valid exact result confirms the original request in Operations');
    assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(key)).operationId, operationId);
    assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(key)).unconfirmed, false);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }));
test('email operations navigation blocks Settings scope changes until the original conflict can be saved', async () => {
  const staff = { id: '20', role: 'super_admin', organizationId: 1, tenantId: 'conflict-tenant',
    authenticationEmail: 'conflict@example.org' };
  const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
  const key = `asap.staff.email-test.${encodeURIComponent(actorKey(staff))}.1`;
  const original = { operationId, id, status: 'failed', lastErrorCode: 'mail_not_configured',
    pending: false, version: 'AAAAAAAAAAE=' };
  let finishRead, exactReads = 0, settingsSaved = false;
  const heldRead = new Promise(resolve => { finishRead = resolve; });
  const exact = lastErrorCode => response(200, { code: 'ok', data: { id, organizationId: 1, operationId,
    status: original.status, version: original.version, deliveryClass: 'operational_test', lastErrorCode } });
  await fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
    await until(() => exactReads === 1, 'Settings starts the exact read');
    const storage = ui.dom.window.sessionStorage;
    const prototype = ui.dom.window.Storage.prototype, setItem = prototype.setItem;
    prototype.setItem = function (name, value) {
      if (name === key && JSON.parse(value).versionConflict) throw new Error('Conflict write unavailable');
      return setItem.call(this, name, value);
    };
    const scope = ui.get('#settings-scope'), send = ui.get('#settings-email-test [data-email-test="send"]');
    const feedback = ui.get('#settings-email-test [data-email-test="result"]');
    function selectScope(value) {
      scope.value = value;
      scope.dispatchEvent(new ui.dom.window.Event('change'));
    }
    try {
      finishRead(exact('provider_timeout'));
      await until(() => /outcome is unconfirmed/.test(feedback.textContent), 'conflicting evidence blocks Send');
      assert.deepEqual(JSON.parse(storage.getItem(key)), original);
      selectScope('2');
      await settle();
      assert.equal(scope.value, 'system');
      assert.match(feedback.textContent, /restore session storage/);
      assert.equal(send.disabled, true);
      ui.get('[data-settings-panel="patron"]').click();
      ui.get('#settings-refresh').click();
      await settle();
      assert.equal(ui.get('[data-settings-panel="smtp"]').getAttribute('aria-selected'), 'true');
      assert.equal(exactReads, 1, 'reloading Settings cannot discard the unsaved conflict');
      assert.equal(send.disabled, true);
      ui.edit('#email-from-name', 'Updated sender');
      ui.get('#settings-save').click();
      await until(() => settingsSaved && ui.get('#settings-message').textContent === 'Settings saved.' && exactReads === 2,
        'saving a new configuration version rechecks the test');
      assert.equal(send.disabled, true, 'the old exact row cannot erase the conflict after saving Settings');
      assert.deepEqual(JSON.parse(storage.getItem(key)), original);
    } finally { prototype.setItem = setItem; }
    selectScope('2');
    await until(() => scope.value === '2', 'scope switch succeeds once the conflict is stored');
    assert.equal(JSON.parse(storage.getItem(key)).versionConflict, true);
    selectScope('system');
    await until(() => exactReads === 3 && /outcome is unconfirmed/.test(feedback.textContent), 'return keeps the conflict after an equal-version read');
    send.dispatchEvent(new ui.dom.window.Event('click'));
    await settle();
    assert.equal(JSON.parse(storage.getItem(key)).operationId, operationId);
    assert.equal(send.disabled, true);
    assert.equal(ui.calls.filter(call => call.init.method === 'POST' && call.url.includes('/email-operations/test?')).length, 0);
  }, { staff, storage: new Map([[key, JSON.stringify(original)]]), api: ({ pathname, init, parsed }) => {
    if (pathname.endsWith(`/email-operations/${id}`)) return ++exactReads === 1 ? heldRead : exact('mail_not_configured');
    if (pathname.endsWith('/settings') && init.method === 'POST') {
      settingsSaved = true;
      return response(200, { code: 'saved', data: { orgId: 'system', version: 'settings-v2' } });
    }
    if (pathname.endsWith('/settings') && settingsSaved && parsed.searchParams.get('orgId') === 'system') {
      return response(200, { ...settingsSnapshot('system'), version: 'settings-v2' });
    }
  } });
});
test('email operations navigation keeps reload and same-scope restoration guarded through a failed exact lookup', async () => {
  const staff = { id: '20', role: 'super_admin', organizationId: 1, tenantId: 'restoration-tenant',
    authenticationEmail: 'restoration@example.org' };
  const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
  const key = `asap.staff.email-test.${encodeURIComponent(actorKey(staff))}.1`;
  const storage = new Map([[key, JSON.stringify({ operationId, id, status: 'failed', lastErrorCode: 'mail_not_configured',
    pending: false, version: 'AAAAAAAAAAE=' })]]);
  for (const restored of [false, true]) {
    let finishRead, exactReads = 0;
    const read = new Promise(resolve => { finishRead = resolve; });
    await fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
      await until(() => exactReads > 0, 'restored Settings starts the exact original lookup');
      const send = ui.get('#settings-email-test [data-email-test="send"]');
      const feedback = ui.get('#settings-email-test [data-email-test="result"]');
      assert.equal(send.disabled, true, `${restored ? 'reload' : 'first restoration'}: held reconciliation blocks Send`);
      assert.match(feedback.textContent, /Checking the current test/);
      send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      finishRead(response(503, { message: 'Exact test lookup unavailable' }));
      await until(() => /outcome is unconfirmed/.test(feedback.textContent), 'failed reconciliation remains actionable');
      assert.equal(send.disabled, true); assert.equal(feedback.hidden, false);
      assert.match(feedback.textContent, /View email operations.*Another test remains blocked.*Reference/);
      send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      const record = JSON.parse(ui.dom.window.sessionStorage.getItem(key));
      assert.equal(record.operationId, operationId); assert.equal(record.id, id);
      assert.equal(record.pending, false); assert.equal(record.status, 'failed');
      assert.equal(record.version, 'AAAAAAAAAAE='); assert.equal(record.unconfirmed, true);
    }, { storage, staff, api: ({ pathname, parsed }) => {
      if (!pathname.endsWith(`/email-operations/${id}`)) return;
      assert.equal(parsed.searchParams.get('organizationId'), '1');
      exactReads += 1; return read;
    } });
  }
});
for (const writeFailure of [false, true]) {
  test(`email operations navigation retains guarded terminal identity after storage removal (write failure: ${writeFailure})`, async () => {
    const staff = { id: '20', role: 'super_admin', organizationId: 1, tenantId: 'storage-tenant',
      authenticationEmail: 'storage@example.org' };
    const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(actorKey(staff))}.1`;
    const storage = new Map([[key, JSON.stringify({ operationId, id, status: 'failed', lastErrorCode: 'mail_not_configured',
      pending: false, version: 'AAAAAAAAAAE=' })]]);
    await fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
      await until(() => JSON.parse(ui.dom.window.sessionStorage.getItem(key)).unconfirmed === true,
        'a real failed exact lookup guards the original terminal request');
      const send = ui.get('#settings-email-test [data-email-test="send"]');
      const feedback = ui.get('#settings-email-test [data-email-test="result"]');
      ui.dom.window.sessionStorage.removeItem(key);
      send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(send.disabled, true); assert.equal(ui.calls.filter(postedCommand).length, 0);
      assert.match(feedback.textContent, /stored test reference is unavailable/);
      const link = ui.get('#settings-email-test [data-email-test="operations"]');
      if (writeFailure) {
        const originalSetItem = ui.dom.window.Storage.prototype.setItem;
        try {
          ui.dom.window.Storage.prototype.setItem = () => { throw new Error('Storage writes unavailable'); };
          link.click(); await settle();
          assert.equal(ui.get('#settings-view').hidden, false, 'failed retention blocks actual departure');
          assert.equal(ui.get('#operations-view').hidden, true);
          assert.match(feedback.textContent, /Keep this page open and restore session storage/);
          assert.equal(ui.dom.window.sessionStorage.getItem(key), null);
          send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
          assert.equal(ui.calls.filter(postedCommand).length, 0);
        } finally { ui.dom.window.Storage.prototype.setItem = originalSetItem; }
      }
      link.click();
      await until(() => !ui.get('#operations-view').hidden && ui.dom.window.document.activeElement === ui.get('#email-operations-table'),
        'retained original identity reaches the scoped Operations log');
      const record = JSON.parse(ui.dom.window.sessionStorage.getItem(key));
      assert.equal(record.operationId, operationId); assert.equal(record.id, id);
      assert.equal(record.status, 'failed'); assert.equal(record.version, 'AAAAAAAAAAE=');
      assert.equal(record.pending, false); assert.equal(record.unconfirmed, true);
      assert.equal(ui.get('#send-test-email').disabled, true);
      assert.match(ui.get('#operations-email-test [data-email-test="result"]').textContent, /outcome is unconfirmed/);
      ui.get('#send-test-email').dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }, { staff, storage, api: ({ pathname }) => {
      if (pathname.endsWith(`/email-operations/${id}`)) return response(503, { message: 'Exact test lookup unavailable' });
      if (pathname.endsWith('/email-operations')) return response(200, { items: [{ id, organizationId: 1, status: 'pending',
        deliveryClass: 'operational_test', deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', canRetry: false }] });
    } });
  });
}
for (const writeFailure of [false, true]) {
  test(`email operations navigation retains original intent when storage disappears before lookup failure (write failure: ${writeFailure})`, async () => {
    const staff = { id: '20', role: 'super_admin', organizationId: 1, tenantId: 'storage-order-tenant',
      authenticationEmail: 'storage-order@example.org' };
    const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(actorKey(staff))}.1`;
    const storage = new Map([[key, JSON.stringify({ operationId, id, status: 'failed', lastErrorCode: 'mail_not_configured',
      pending: false, version: 'AAAAAAAAAAE=' })]]);
    let finishRead, exactReads = 0;
    const heldRead = new Promise(resolve => { finishRead = resolve; });
    await fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
      await until(() => exactReads > 0, 'the original terminal lookup is held');
      const send = ui.get('#settings-email-test [data-email-test="send"]');
      const feedback = ui.get('#settings-email-test [data-email-test="result"]');
      ui.dom.window.sessionStorage.removeItem(key);
      finishRead(response(503, { message: 'Exact test lookup unavailable' }));
      await until(() => /stored test reference is unavailable/.test(feedback.textContent), 'lookup failure notices missing storage');
      assert.equal(send.disabled, true, 'the early missing-storage return guards the original terminal request');
      assert.equal(ui.dom.window.sessionStorage.getItem(key), null);
      send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      const link = ui.get('#settings-email-test [data-email-test="operations"]');
      if (writeFailure) {
        const originalSetItem = ui.dom.window.Storage.prototype.setItem;
        try {
          ui.dom.window.Storage.prototype.setItem = () => { throw new Error('Storage writes unavailable'); };
          link.click(); await settle();
          assert.equal(ui.get('#settings-view').hidden, false);
          assert.equal(ui.get('#operations-view').hidden, true, 'failed persistence blocks departure');
          assert.match(feedback.textContent, /Keep this page open and restore session storage/);
          assert.equal(ui.dom.window.sessionStorage.getItem(key), null);
          send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
          assert.equal(ui.calls.filter(postedCommand).length, 0);
        } finally { ui.dom.window.Storage.prototype.setItem = originalSetItem; }
      }
      link.click();
      await until(() => !ui.get('#operations-view').hidden && ui.dom.window.document.activeElement === ui.get('#email-operations-table'),
        'original guarded intent is retained before Operations takes ownership');
      const record = JSON.parse(ui.dom.window.sessionStorage.getItem(key));
      assert.equal(record.operationId, operationId); assert.equal(record.id, id);
      assert.equal(record.unconfirmed, true); assert.equal(record.pending, false);
      assert.equal(record.status, 'failed'); assert.equal(record.version, 'AAAAAAAAAAE=');
      assert.equal(ui.get('#send-test-email').disabled, true);
      ui.get('#send-test-email').dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }, { staff, storage, api: ({ pathname }) => {
      if (pathname.endsWith(`/email-operations/${id}`)) { exactReads += 1; return heldRead; }
      if (pathname.endsWith('/email-operations')) return response(200, { items: [{ id, organizationId: 1, status: 'pending',
        deliveryClass: 'operational_test', deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', canRetry: false }] });
    } });
    let finishRestoredRead, restoredReads = 0;
    const restoredRead = new Promise(resolve => { finishRestoredRead = resolve; });
    await fixture('?stage=settings&settingsScope=system#settings-smtp', async ui => {
      await until(() => restoredReads > 0, 'reload reconciles the retained original reference');
      const send = ui.get('#settings-email-test [data-email-test="send"]');
      assert.equal(send.disabled, true); send.dispatchEvent(new ui.dom.window.Event('click')); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(key)).operationId, operationId);
      finishRestoredRead(response(200, { code: 'ok', data: { id, organizationId: 1, operationId, status: 'sent', deliveryClass: 'operational_test',
        sentUtc: '2026-11-01T06:01:00Z', deliveryMode: 'postmark', version: 'AAAAAAAAAAM=' } }));
      await until(() => send.disabled === false, 'fresh valid completion restores ordinary new-send permission');
      const record = JSON.parse(ui.dom.window.sessionStorage.getItem(key));
      assert.equal(record.operationId, operationId); assert.equal(record.id, id);
      assert.equal(record.status, 'sent'); assert.equal(record.version, 'AAAAAAAAAAM=');
      assert.equal(record.unconfirmed, false); assert.equal(record.pending, false);
      assert.equal(ui.calls.filter(postedCommand).length, 0);
    }, { staff, storage, api: ({ pathname }) => {
      if (pathname.endsWith(`/email-operations/${id}`)) { restoredReads += 1; return restoredRead; }
    } });
  });
}
for (const [role, scope, expected] of [['super_admin', 'system', 'all'], ['super_admin', '2', '2'], ['admin', '2', '2']]) {
  test(`staff audit guarded navigation uses authorized roster scope ${role} ${scope}`, () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-staff`, async ui => {
      const link = ui.get('#staff-audit-history');
      assert.ok(link); assert.equal(ui.get('#settings-staff-audit-list'), null); assert.equal(ui.get('#staff-audit-refresh'), null);
      ui.get('#staff-add-toggle').click();
      ui.edit('#staff-add-email', 'unsaved-person@example.org');
      const before = ui.dom.window.location.href;
      link.click(); await settle();
      assert.equal(ui.get('#settings-view').hidden, false); assert.equal(ui.get('#staff-add-email').value, 'unsaved-person@example.org');
      assert.equal(ui.dom.window.location.href, before);
      assert.equal(ui.calls.some(call => new URL(call.url, 'https://localhost').pathname.endsWith('/audit')), false);
      ui.allowDiscard(); link.click();
      await until(() => ui.get('#operations-view').hidden === false && ui.dom.window.document.activeElement === ui.get('#audit-search'), 'staff audit filtered and focused');
      assert.equal(ui.params().get('opSection'), 'audit'); assert.equal(ui.params().get('auditScope'), expected);
      assert.equal(ui.get('#audit-category').value, 'staff'); assert.equal(ui.get('#audit-scope').value, expected);
      assert.equal(ui.calls.filter(postedCommand).length, 0);
      const entries = ui.dom.window.history.length;
      for (const query of ['R', 'Re', 'Recorded person']) ui.edit('#audit-search', query);
      assert.equal(ui.dom.window.history.length, entries, 'typed filters replace the accepted route without character-by-character history');
      assert.equal(ui.params().get('auditSearch'), 'Recorded person');
      ui.get('#operations-email-tab').click(); await settle(); assert.equal(ui.params().get('opSection'), 'email');
      await ui.back(); assert.equal(ui.get('#operations-audit-panel').hidden, false); assert.equal(ui.get('#audit-category').value, 'staff');
      assert.equal(ui.get('#audit-search').value, 'Recorded person');
      await ui.forward(); assert.equal(ui.get('#operations-email-panel').hidden, false);
      await ui.back(); await ui.back();
      assert.equal(ui.get('#settings-view').hidden, false, 'the Staff entry is one navigation step from Settings');
      if (ui.get('#staff-add-form').hidden) ui.get('#staff-add-toggle').click();
      ui.denyDiscard(); ui.edit('#staff-add-email', 'keep-forward-draft@example.org');
      await ui.forward();
      assert.equal(ui.get('#settings-view').hidden, false); assert.equal(ui.get('#staff-add-email').value, 'keep-forward-draft@example.org');
      ui.allowDiscard(); await ui.forward();
      assert.equal(ui.get('#operations-audit-panel').hidden, false); assert.equal(ui.get('#audit-search').value, 'Recorded person');
    }, { role, staff: { organizationId: role === 'admin' ? 2 : 1 } }));
}

test('committed title status synchronizes detail queue and accepted URL', () => fixture(`?stage=suggestion&scope=2&request=${id}&marker=keep#anchor`, async ui => {
  await until(() => ui.get('#request-dialog').open, 'detail open');
  ui.setOperation(() => response(200, { committed: true,
    request: { ...ui.readRequest(), version: 'v2', status: 'pending_hold' }, finalStatus: 'pending_hold' }));
  ui.allowDiscard();
  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
  const review = ui.get('.action-choice');
  assert.ok(review, 'Already own opens its inline review without committing');
  assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
  await until(() => review.querySelector('button[type="submit"]'), 'exact catalog match returned');
  review.querySelector('button[type="submit"]').click();
  await until(() => ui.get('#request-dialog-status').textContent === 'Pending hold', 'committed detail status');
  assert.equal(ui.params().get('stage'), 'pending_hold');
  assert.equal(ui.get('[data-status="pending_hold"]').getAttribute('aria-selected'), 'true');
  assert.equal(ui.params().get('request'), id);
  assert.equal(ui.params().get('marker'), 'keep');
  assert.equal(ui.dom.window.location.hash, '#anchor');
}));
test('committed status during target validation retains the accepted detail entry', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    await ui.open();
    let validateScope;
    ui.setApi(({ pathname }) => pathname.endsWith('/organizations')
      ? new Promise(done => { validateScope = done; }) : undefined);
    ui.dom.window.history.back();
    await until(() => validateScope, 'target validation pending');
    ui.setOperation(() => response(200, { committed: true,
      request: { ...ui.readRequest(), version: 'v2', status: 'pending_hold' }, finalStatus: 'pending_hold' }));
    ui.allowDiscard();
    [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
    const review = ui.get('.action-choice');
    assert.ok(review, 'Already own opens its inline review without committing');
    assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
    await until(() => review.querySelector('button[type="submit"]'), 'exact catalog match returned');
    review.querySelector('button[type="submit"]').click();
    await until(() => ui.get('#request-dialog-status').textContent === 'Pending hold', 'committed source detail');
    validateScope(response(200, { code: 'ok', data: defaultOrganizations }));
    await until(() => ui.params().get('request') === id && ui.params().get('stage') === 'pending_hold', 'updated accepted source restored');
    assert.equal(ui.get('#request-dialog').open, true);
    assert.equal(ui.get('[data-status="pending_hold"]').getAttribute('aria-selected'), 'true');
  }));
test('authoritative deep-link title stage follows current server detail', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    await until(() => ui.get('#request-dialog').open, 'authoritative detail opened');
    assert.equal(ui.params().get('stage'), 'pending_hold');
    assert.equal(ui.get('[data-status="pending_hold"]').getAttribute('aria-selected'), 'true');
  }, { status: 'pending_hold' }));
test('committed copy status synchronizes detail tab and accepted URL', () =>
  fixture('?stage=additional_copies&scope=2&request=71', async ui => {
    await until(() => ui.get('#request-dialog').open, 'copy detail open');
    ui.setOperation(() => response(200, { committed: true,
      request: { ...ui.readCopyRequest(), version: 'copy-v2', status: 'closed' }, finalStatus: 'closed' }));
    ui.allowDiscard();
    [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Close task').click();
    await until(() => ui.get('.detail-meta .status-badge').textContent === 'Closed', 'committed copy status');
    assert.equal(ui.params().get('copyStatus'), 'closed');
    assert.equal(ui.params().get('request'), '71');
    assert.equal(ui.get('[data-copy-status="closed"]').getAttribute('aria-selected'), 'true');
  }, { copyRequest: { id: '71' } }));
for (const [stage, view, refresh, endpoint, scopeControl] of [
  ['suggestion', 'queue', '#refresh-queue', '/title-requests/queue', '#library-scope'],
  ['additional_copies', 'additional-copies', '#refresh-additional-copies', '/additional-copies', '#additional-copy-library-scope']
]) {
  test(`authoritative ${view} scope synchronizes accepted URL without losing request identity`, () =>
    fixture(`?stage=${stage}&scope=2&marker=keep#anchor`, async ui => {
      ui.setApi(({ pathname }) => pathname.endsWith(endpoint) ? response(200, { scope: 'all', status: 'open',
        organizations: [{ id: 2, name: 'Library A', organizationCodeId: 2, isActive: true }],
        availableLibraries: [{ id: 2, name: 'Library A', organizationCodeId: 2, isActive: true }], items: [] }) : undefined);
      ui.get(refresh).click();
      await until(() => ui.get(scopeControl).value === 'all', 'accepted authoritative scope');
      assert.equal(ui.params().get('scope'), 'all');
      assert.equal(ui.params().get('marker'), 'keep');
      assert.equal(ui.dom.window.location.hash, '#anchor');
    }));
}
for (const exit of ['close', 'escape', 'top-level', 'back', 'sign-out']) {
  test(`dirty request blocks ${exit}`, () => fixture('?stage=suggestion&scope=2', async ui => {
    await ui.open();
    ui.edit('.edit-form input', 'Unsaved title');
    const activeUrl = ui.dom.window.location.href;
    if (exit === 'close') ui.get('#close-request').click();
    if (exit === 'escape') ui.get('#request-dialog').dispatchEvent(new ui.dom.window.Event('cancel', { cancelable: true }));
    if (exit === 'top-level') ui.get('[data-view="profile"]').click();
    if (exit === 'back') await ui.back();
    if (exit === 'sign-out') ui.get('#sign-out').click();
    await settle();
    assert.equal(ui.get('#request-dialog').open, true);
    assert.equal(ui.get('.edit-form input').value, 'Unsaved title');
    assert.equal(ui.dom.window.location.href, activeUrl);
    assert.equal(ui.confirms.length, 1);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    const unload = new ui.dom.window.Event('beforeunload', { cancelable: true });
    ui.dom.window.dispatchEvent(unload);
    assert.equal(unload.defaultPrevented, true);
    ui.allowDiscard();
    ui.get('#close-request').click();
    await settle();
    assert.equal(ui.get('#request-dialog').open, false);
    const cleanUnload = new ui.dom.window.Event('beforeunload', { cancelable: true });
    ui.dom.window.dispatchEvent(cleanUnload);
    assert.equal(cleanUnload.defaultPrevented, false);
  }));
}

test('dirty Settings sign-out requires discard and preserves the draft when declined', () =>
  fixture('?stage=settings#settings-patron', async ui => {
    await until(() => !ui.get('#settings-form').hidden, 'settings editor loaded');
    ui.edit('#patron-login-note', 'Unsaved login note');
    ui.get('#sign-out').click(); await settle();
    assert.equal(ui.get('#workspace').hidden, false);
    assert.equal(ui.get('#patron-login-note').value, 'Unsaved login note');
    assert.equal(ui.params().get('stage'), 'settings');
    assert.equal(ui.confirms.length, 1);
    assert.ok(!ui.calls.some(call => call.url.endsWith('/sign-out')));
    ui.allowDiscard(); ui.get('#sign-out').click();
    await until(() => ui.get('#workspace').hidden, 'confirmed discard permits sign-out');
  }));

test('pending and uncertain Settings mutations block sign-out until authoritative reload', () =>
  fixture('?stage=settings#settings-patron', async ui => {
    await until(() => !ui.get('#settings-form').hidden, 'settings editor loaded');
    ui.edit('#patron-login-note', 'Unsaved login note');
    let reject;
    ui.setOperation(() => new Promise((resolve, fail) => { reject = fail; }));
    ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => reject, 'settings save dispatched');
    ui.get('#sign-out').click(); await settle();
    assert.match(ui.get('#app-status').textContent, /Wait for the settings change/);
    reject(new Error('Connection lost')); await settle();
    ui.get('#sign-out').click(); await settle();
    assert.match(ui.get('#app-status').textContent, /uncertain change/);
    assert.equal(ui.confirms.length, 0);
    assert.ok(!ui.calls.some(call => call.url.endsWith('/sign-out')));
    ui.allowDiscard();
    ui.get('#settings-refresh').click();
    await until(() => ui.get('#patron-login-note').value === 'Saved login note', 'authoritative settings reload');
    ui.setOperation(null); ui.get('#sign-out').click();
    await until(() => ui.get('#workspace').hidden, 'reviewed settings permit sign-out');
  }));
test('dirty request blocks claim and unrelated workflow actions', () => fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
  ui.edit('.edit-form input', 'Unsaved title');
  for (const label of ['Claim', 'Purchase', 'Ready for hold', 'Close silently']) {
    [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === label)?.click();
    await settle();
  }
  assert.equal(ui.calls.filter(postedCommand).length, 0);
  assert.equal(ui.get('.edit-form input').value, 'Unsaved title');
  assert.match(ui.get('#app-status').textContent, /save|revert/i);
}));
test('hold recovery guards editor drafts and refreshes authoritatively after its result', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const reconcile = () => [...document.querySelectorAll('.hold-operation button')]
      .find(button => button.textContent === 'Reconcile provider state');
    ui.allowDiscard();
    ui.edit('.edit-form input', 'Unsaved recovery draft');
    reconcile().click(); await settle();
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    assert.equal(ui.get('.edit-form input').value, 'Unsaved recovery draft');
    [...document.querySelectorAll('.request-save-footer button')].find(button => button.textContent === 'Revert changes').click(); await settle();
    let resolve;
    ui.setOperation(() => new Promise(done => { resolve = done; }));
    reconcile().click(); await until(() => resolve, 'hold recovery dispatched');
    assert.equal(ui.get('.edit-form input').disabled, true);
    ui.get('[data-view="profile"]').click();
    assert.equal(ui.get('#request-dialog').open, true);
    resolve(response(200, { committed: true, code: 'updated', operationId: '71', finalStatus: 'pending_hold' }));
    await until(() => /reconciliation recorded/.test(ui.get('#app-status').textContent), 'hold recovery result announced');
    assert.ok(ui.calls.filter(call => new URL(call.url, 'https://localhost').pathname.endsWith(`/title-requests/${id}`)).length >= 2,
      'The authoritative recovery must refresh its detail despite the navigation guard');
    assert.equal(ui.get('.edit-form input').disabled, false);
    assert.equal(ui.get('.edit-form input').value, 'Saved title');
  }, { status: 'pending_hold', holdOperation: { id: '71', version: 'operation-v1', state: 'outcome_unknown',
    phase: 'acquired', attemptNumber: 1, canReconcile: true } }));
for (const action of ['Already own', 'Ready for hold', 'Purchase']) {
  test(`persisted verified BIB permits ${action} after reopen`, () => fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    ui.allowDiscard();
    [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === action).click();
    const review = ui.get('.action-choice');
    assert.ok(review, `${action} opens its inline review`);
    await until(() => review.querySelector('button[type="submit"]'), 'workflow review ready');
    const reads = ui.calls.filter(postedCommand);
    assert.deepEqual(reads.map(call => call.url), action === 'Already own' ? ['/api/asap/staff/bib-lookup'] : []);
    review.querySelector('button[type="submit"]').click();
    await until(() => ui.calls.some(call => call.url.endsWith('/action') && call.init.method === 'POST'), 'persisted verification preflight');
  }, { status: action === 'Ready for hold' ? 'outstanding_purchase' : 'suggestion' }));
}
test('changed BIB or identifier cannot inherit authoritative verification', () => fixture(`?request=${id}`, async ui => {
  ui.allowDiscard();
  ui.edit('.edit-form input[inputmode="numeric"]', '9002');
  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
  await settle();
  assert.equal(ui.calls.filter(postedCommand).length, 0);
  ui.edit('.edit-form input[inputmode="numeric"]', '9001');
  ui.edit('.edit-form input[maxlength="100"]', '9780000000002');
  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
  await until(() => ui.get('.action-choice button[type="submit"]'), 'saved BIB verified by a fresh lookup');
  const reads = ui.calls.filter(postedCommand);
  assert.deepEqual(reads.map(call => call.url), ['/api/asap/staff/bib-lookup']);
  assert.equal(JSON.parse(reads[0].init.body).bibId, 9001);
  assert.equal(ui.get('.edit-form input[maxlength="100"]').value, '9780000000002');
}));

test('Already own retry refreshes the queue after a concurrent close', () => fixture(`?request=${id}`, async ui => {
  const closedTab = ui.get('[data-status="closed"]');
  const closedCount = () => closedTab.querySelector('.status-count').textContent.trim();
  assert.equal(closedCount(), '(0)');
  ui.setApi(({ pathname, request }) => {
    if (!pathname.endsWith('/bib-lookup')) return;
    Object.assign(request, { version: 'v2', status: 'closed' });
    return response(200, { bibId: 9001, requestId: id, libraryOrgId: request.libraryOrgId,
      version: request.version, title: 'Catalog title' });
  });
  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
  await until(() => ui.get('.automatic-hold-review-refresh button'), 'stale lookup offers a retry');
  ui.get('.automatic-hold-review-refresh button').click();
  await until(() => ui.get('#request-dialog-status').textContent === 'Closed', 'request reflects the concurrent close');
  await ui.closeDetail();
  assert.equal(closedTab.getAttribute('aria-selected'), 'true');
  await until(() => closedCount() === '(1)' && ui.get('#request-grid .request-title-link')?.textContent === 'Saved title',
    'the closed queue displays the moved request without a manual refresh');
  assert.equal(ui.calls.filter(call => call.url.endsWith('/action')).length, 0);
}));

for (const [scenario, confirmed, firstDetailFails, queueFailure, retryQueue] of [
  ['keeps an uncertain save when the queue session expires', false, false, 401],
  ['keeps an uncertain save when details cannot refresh', false, true, null],
  ['clears an uncertain save after both reads succeed', false, false, null],
  ['clears a confirmed save after Retry current request', true, true, null],
  ['keeps a confirmed save when Retry cannot refresh the queue', true, true, 503],
  ['clears an uncertain save after a later queue refresh', false, false, 503, true],
  ['clears a confirmed save after a later queue refresh', true, true, 503, true]
]) test(`Save recovery ${scenario}`, () => fixture(`?request=${id}`, async ui => {
  const savedNote = 'Note from refreshed details';
  const recoveryQueueRead = confirmed ? 2 : 1;
  let submitted = false, expireQueue = false, detailReads = 0, queueReads = 0, finishQueue;
  ui.setApi(({ pathname }) => {
    if (!submitted) return;
    if (pathname.endsWith(`/title-requests/${id}`) && ++detailReads === 1 && firstDetailFails) {
      return response(503, { message: 'Details temporarily unavailable' });
    }
    if (pathname.endsWith('/title-requests/queue')) {
      queueReads += 1;
      if (expireQueue) return response(401, { code: 'staff_session_invalid' });
      if (queueFailure && queueReads === recoveryQueueRead) {
        return new Promise(resolve => { finishQueue = () => resolve(response(queueFailure, {
          code: queueFailure === 401 ? 'staff_session_invalid' : 'queue_unavailable'
        })); });
      }
    }
  });
  ui.setOperation(() => {
    submitted = true;
    Object.assign(ui.readRequest(), { version: 'v2', autohold: true, notes: savedNote });
    if (!confirmed) throw new TypeError('Failed to fetch');
    return response(200, { committed: true, request: null, refreshUnavailable: true, finalStatus: 'suggestion' });
  });

  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
  await until(() => ui.get('.action-choice button[type="submit"]'), 'catalog review ready');
  ui.get('.edit-form .form-field-checkbox input').click();
  ui.get('.request-save-footer button[type="submit"]').click();
  if (firstDetailFails) {
    await until(() => /could not refresh/.test(ui.get('.automatic-hold-review-refresh [role="alert"]')?.textContent),
      'details failed with Retry current request available');
    assert.equal(ui.get('.edit-form textarea').value, '');
    assert.equal(ui.get('.request-save-footer button[type="submit"]').disabled, true);
  }
  if (confirmed) {
    await until(() => queueReads === 1 && !ui.get('#refresh-queue').disabled, 'initial queue refresh succeeded');
    ui.get('.automatic-hold-review-refresh button').click();
  }
  if (!firstDetailFails || confirmed) {
    await until(() => ui.get('.edit-form textarea').value === savedNote, 'authoritative details rendered');
    if (queueFailure) {
      await until(() => finishQueue, 'recovery queue is in flight');
      finishQueue();
    }
    if (queueFailure !== 401) {
      await until(() => queueReads === recoveryQueueRead && !ui.get('#refresh-queue').disabled, 'recovery queue settled');
    }
  } else {
    assert.equal(queueReads, 0);
  }
  if (retryQueue) {
    assert.match(ui.get('#status-count-state').textContent, /Current requests unavailable/);
    ui.get('#refresh-queue').click();
    await until(() => queueReads === recoveryQueueRead + 1 && ui.get('#status-count-state').textContent === '',
      'later queue refresh restored the counts');
  }
  if (queueFailure !== 401) {
    expireQueue = true;
    ui.get('#refresh-queue').click();
  }
  await until(() => ui.get('#workspace').hidden, 'the sign-in screen is shown');
  const message = ui.get('#signed-out-message').textContent;
  if (!retryQueue && confirmed && queueFailure) {
    assert.match(message, /^Request changes saved\..*Sign in again to review the committed request\.$/);
  } else if (!retryQueue && !confirmed && (firstDetailFails || queueFailure)) {
    assert.equal(message, 'The save outcome could not be confirmed. Refresh before continuing. Sign in again to check the authoritative result before retrying.');
  } else {
    assert.equal(message, 'Your staff session ended or no longer has access. Sign in again.');
  }
  assert.equal(ui.calls.filter(call => call.url.endsWith('/action') && call.init.method === 'POST').length, 1,
    'Recovery never resubmits the save');
}, { request: { autohold: false } }));

for (const lateQueueExpires of [false, true]) test(`Already own retry keeps a newer uncertain save after the older queue ${lateQueueExpires ? 'expires' : 'refreshes'}`, () => fixture(`?request=${id}`, async ui => {
  let finishLookup, finishFirstRead, saves = 0, subsequentQueueReads = 0, expireQueue = lateQueueExpires;
  ui.setApi(({ pathname, request }) => {
    if (pathname.endsWith('/bib-lookup')) {
      const match = { bibId: 9001, requestId: id, libraryOrgId: request.libraryOrgId,
        version: request.version, title: 'Catalog title' };
      if (saves) return response(200, match);
      return new Promise(resolve => { finishLookup = () => resolve(response(200, { ...match,
        queueActions: { useBib: { blockingReason: 'stale_version' } } })); });
    }
    if (pathname.endsWith(`/title-requests/${id}`)) {
      if (saves === 2) return response(503, { message: 'Details temporarily unavailable' });
      if (saves === 1 && !finishFirstRead) {
        const saved = { ...request };
        return new Promise(resolve => { finishFirstRead = () => resolve(response(200, saved)); });
      }
    }
    if (saves === 2 && pathname.endsWith('/title-requests/queue')) {
      subsequentQueueReads += 1;
      if (expireQueue) return response(401, { code: 'staff_session_invalid' });
    }
  });
  ui.setOperation(({ init }) => {
    saves += 1;
    if (saves === 2) throw new TypeError('Failed to fetch');
    Object.assign(ui.readRequest(), { version: 'v2', notes: JSON.parse(init.body).notes });
    return response(200, { committed: true, request: null, refreshUnavailable: true, finalStatus: 'suggestion' });
  });

  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Already own').click();
  await until(() => finishLookup, 'catalog lookup is in flight');
  ui.edit('.edit-form textarea', 'First note');
  ui.get('.request-save-footer button[type="submit"]').click();
  await until(() => finishFirstRead, 'committed first save is waiting on details');
  finishLookup();
  await until(() => ui.get('.automatic-hold-review-refresh button'), 'stale lookup offers a retry');
  ui.get('.automatic-hold-review-refresh button').click();
  await until(() => ui.get('.action-choice button[type="submit"]') && !ui.get('#refresh-queue').disabled,
    'retry restores the review for the saved request');

  ui.edit('.edit-form textarea', 'Second note');
  ui.get('.request-save-footer button[type="submit"]').click();
  await until(() => /could not refresh/.test(ui.get('.automatic-hold-review-refresh [role="alert"]')?.textContent),
    'second save and its recovery read both lose their results');
  finishFirstRead();
  if (!lateQueueExpires) {
    await until(() => subsequentQueueReads === 1 && !ui.get('#refresh-queue').disabled, 'older queue refresh succeeded');
    expireQueue = true;
    ui.get('#refresh-queue').click();
  }
  await until(() => ui.get('#workspace').hidden, 'a queue refresh expires the session');
  assert.match(ui.get('#signed-out-message').textContent, /The save outcome could not be confirmed/);
  assert.equal(ui.calls.filter(call => call.url.endsWith('/action') && call.init.method === 'POST').length, 2,
    'Only the two deliberate saves submit a mutation');
}));

test('explicit revert keeps the detail and clears only the discarded draft', () => fixture(`?request=${id}`, async ui => {
  ui.edit('.edit-form input', 'Unsaved title');
  [...document.querySelectorAll('.request-save-footer button')].find(button => button.textContent === 'Revert changes').click(); await settle();
  assert.equal(ui.get('.edit-form input').value, 'Unsaved title', 'declined revert retains draft');
  ui.allowDiscard();
  [...document.querySelectorAll('.request-save-footer button')].find(button => button.textContent === 'Revert changes').click(); await settle();
  assert.equal(ui.get('.edit-form input').value, 'Saved title');
  assert.equal(ui.get('#request-dialog').open, true);
  const unload = new ui.dom.window.Event('beforeunload', { cancelable: true });
  ui.dom.window.dispatchEvent(unload);
  assert.equal(unload.defaultPrevented, false);
  assert.equal(ui.calls.filter(postedCommand).length, 0);
}));

for (const discardAction of ['Revert changes', 'Close']) {
  test(`Already own retained Author is discarded by ${discardAction}`, () => fixture(`?request=${id}`, async ui => {
    const author = () => ui.get('.edit-form').elements[1];
    const button = label => [...document.querySelectorAll('#request-dialog button')]
      .find(button => button.textContent.trim() === label);
    const assertClean = () => {
      assert.equal(author().value, 'Persisted author');
      assert.equal(ui.get('.request-save-state').dataset.state, 'clean');
      assert.equal(button('Save changes').disabled, true);
      assert.equal(button('Revert changes').disabled, true);
      assert.equal(protectedUnload(ui), false);
      assert.equal(ui.get('.edit-form input[inputmode="numeric"]').value, '9001');
      assert.equal(ui.get('#request-dialog-status').textContent, 'Pending hold');
      assert.doesNotMatch(ui.get('.bib-link-outcome')?.textContent || '', /Other request edits remain unsaved/,
        'A clean editor must not claim that other edits remain unsaved');
    };
    author().value = 'Unrelated Author draft';
    author().dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
    button('Already own').click();
    button('Search Polaris catalog').click();
    ui.get('#polaris-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => ui.get('#polaris-results button'), 'Polaris result');
    ui.get('#polaris-results button').click();
    await until(() => !ui.get('#polaris-dialog').open, 'BIB selected');
    ui.setOperation(({ init }) => {
      const body = JSON.parse(init.body);
      assert.equal(body.action, 'alreadyOwn');
      assert.equal(body.author, undefined);
      Object.assign(ui.readRequest(), { version: 'v2', bibid: 9001, bibidStaffVerified: true, status: 'pending_hold' });
      return response(200, { committed: true, request: ui.readRequest(), finalStatus: 'pending_hold' });
    });
    button('Save Bib ID and move to Pending hold').click();
    await until(() => ui.get('#request-dialog-status').textContent === 'Pending hold', 'BIB action committed');
    assert.equal(author().value, 'Unrelated Author draft');
    assert.equal(ui.get('.request-save-state').dataset.state, 'dirty');
    assert.equal(protectedUnload(ui), true);
    assert.equal(ui.readRequest().author, 'Persisted author');
    assert.match(ui.get('.bib-link-outcome').textContent, /BIB association and Already own action saved.*Pending hold.*Other request edits remain unsaved/);

    button(discardAction).click(); await settle();
    assert.equal(author().value, 'Unrelated Author draft', 'Declining discard keeps the retained draft');
    assert.match(ui.get('.bib-link-outcome').textContent, /Other request edits remain unsaved/,
      'Declining discard must keep the accurate unsaved-edits status');
    ui.allowDiscard();
    button(discardAction).click(); await settle();
    if (discardAction === 'Revert changes') {
      assertClean();
      assert.match(ui.get('.bib-link-outcome').textContent, /BIB association and Already own action saved.*Pending hold/,
        'Revert preserves the successful BIB result');
      author().value = 'Fresh Author draft after Revert';
      author().dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
      assert.equal(protectedUnload(ui), true);
      assert.match(ui.get('.bib-link-outcome').textContent, /Other request edits remain unsaved/,
        'The banner must still report a fresh draft after Revert');
      author().value = 'Persisted author';
      author().dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
      assertClean();
      const confirmations = ui.confirms.length;
      await ui.closeDetail();
      assert.equal(ui.confirms.length, confirmations, 'Reverted editor closes without another discard prompt');
    } else {
      await until(() => !ui.get('#request-dialog').open, 'discard closed the editor');
    }
    await ui.open();
    assertClean();
    ui.get('#refresh-queue').click(); await settle();
    assertClean();
    assert.equal(ui.calls.filter(call => call.url.endsWith('/action') && call.init.method === 'POST').length, 1,
      'Discard and refresh leave the successful BIB action intact without another mutation');
  }, { verified: false, request: { author: 'Persisted author', bibid: null } }));
}

test('empty authoritative publication is clean even with configured choices', () => fixture(`?request=${id}`, async ui => {
  assert.equal(ui.get('.edit-form select[aria-label="Publication timing"]').value, '');
  const unload = new ui.dom.window.Event('beforeunload', { cancelable: true });
  ui.dom.window.dispatchEvent(unload);
  assert.equal(unload.defaultPrevented, false);
  await ui.closeDetail();
  assert.equal(ui.confirms.length, 0);
}));
test('save protects fields while pending and clears draft after authoritative success', () => fixture('?stage=suggestion', async ui => {
  ui.edit('#request-search', 'Saved title');
  await ui.open();
  assert.equal(ui.get('#requests-count').textContent, ' (1)');
  let resolve;
  ui.edit('.edit-form input', 'Saved browser draft');
  ui.setOperation(() => new Promise(done => { resolve = done; }));
  ui.get('.edit-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
  await until(() => resolve, 'save dispatched');
  assert.equal(ui.get('.edit-form input').disabled, true);
  ui.get('#close-request').click();
  assert.equal(ui.get('#request-dialog').open, true);
  assert.equal(ui.confirms.length, 0);
  const saved = { ...ui.readRequest(), version: 'v2', title: 'Saved browser draft' };
  ui.setApi(({ pathname }) => pathname.endsWith('/title-requests/queue') ? response(200, { scope: 'all', items: [saved], organizations: [] }) : undefined);
  resolve(response(200, { committed: true, request: saved }));
  await until(() => ui.get('.edit-form input').value === 'Saved browser draft' && !ui.get('.edit-form input').disabled, 'saved detail rendered');
  await until(() => ui.get('#requests-count').textContent === ' (0)', 'saved title no longer matches the queue search');
  const unload = new ui.dom.window.Event('beforeunload', { cancelable: true });
  ui.dom.window.dispatchEvent(unload);
  assert.equal(unload.defaultPrevented, false);
  await ui.closeDetail();
  assert.equal(ui.confirms.length, 0);
}));
test('new authoritative version cannot inherit ephemeral verification', () => fixture(`?request=${id}`, async ui => {
  [...document.querySelectorAll('.edit-form button')].find(button => button.textContent === 'Search Polaris catalog').click();
  ui.get('#polaris-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
  await until(() => ui.get('#polaris-results button'), 'Polaris result');
  ui.get('#polaris-results button').click();
  await until(() => !ui.get('#polaris-dialog').open, 'BIB selected for v1');
  ui.setOperation(() => response(200, { committed: true, request: { ...ui.readRequest(), version: 'v2', bibidStaffVerified: false } }));
  ui.get('.edit-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
  await until(() => /Request changes saved/.test(ui.get('#app-status').textContent), 'v2 authoritative response');
  assert.equal(ui.get('.polaris-selection-context').textContent, '');
  const posts = ui.calls.filter(call => call.url.endsWith('/action')).length;
  ui.allowDiscard();
  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent === 'Already own').click(); await settle();
  const review = ui.get('.action-choice');
  assert.equal(ui.get('.automatic-hold-review-refresh [role=alert]').textContent,
    'The request or catalog match changed. Refresh the current request before continuing.',
    'The v2 review rejects the catalog response scoped to v1.');
  assert.equal(ui.get('.polaris-selection-context').textContent, '', 'A new request version has no inherited ephemeral verification details.');
  assert.equal(ui.calls.filter(call => call.url.endsWith('/action')).length, posts, 'Already own cannot mutate until this version has a verified BIB.');
  assert.equal(review.querySelector('button[type=submit]'), null);
}, { verified: false }));
test('open close back does not reopen the closed request', () => fixture('?stage=profile', async ui => {
  ui.get('[data-view="queue"]').click(); await settle();
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await ui.open(); await ui.closeDetail();
    assert.equal(ui.params().has('request'), false);
  }
  await ui.back();
  assert.equal(ui.get('#request-dialog').open, false);
  assert.equal(ui.params().get('stage'), 'profile');
  assert.equal(ui.get('#profile-view').hidden, false);
}));
test('direct detail close replaces its route', () => fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
  const length = ui.dom.window.history.length;
  await ui.closeDetail();
  assert.equal(ui.params().has('request'), false);
  assert.equal(ui.dom.window.history.length, length);
}));
test('profile direct route and back forward round trip', () => fixture('?stage=profile', async ui => {
  assert.equal(ui.get('#profile-view').hidden, false);
  ui.get('[data-view="queue"]').click(); await settle();
  await ui.back();
  assert.equal(ui.get('#profile-view').hidden, false);
  await ui.forward();
  assert.equal(ui.get('#queue-view').hidden, false);
  ui.get('[data-view="profile"]').click(); await settle();
  assert.equal(ui.params().get('stage'), 'profile');
}));
test('additional copy closed and scope direct route and history', () => fixture('?stage=additional_copies&scope=3&copyStatus=closed', async ui => {
  assert.equal(ui.get('#additional-copy-library-scope').value, '3');
  assert.equal(ui.get('[data-copy-status="closed"]').getAttribute('aria-selected'), 'true');
  ui.get('[data-copy-status="open"]').click(); await settle();
  ui.get('#additional-copy-library-scope').value = '2';
  ui.get('#additional-copy-library-scope').dispatchEvent(new ui.dom.window.Event('change')); await settle();
  assert.equal(ui.params().get('scope'), '2');
  await ui.back();
  assert.equal(ui.get('#additional-copy-library-scope').value, '3');
  await ui.back();
  assert.equal(ui.get('[data-copy-status="closed"]').getAttribute('aria-selected'), 'true');
  await ui.forward();
  assert.equal(ui.get('[data-copy-status="open"]').getAttribute('aria-selected'), 'true');
}));
for (const scope of ['1', '99', 'bad']) {
  test(`invalid operational scope ${scope} canonicalizes`, () => fixture(`?stage=suggestion&scope=${scope}`, async ui => {
    assert.equal(ui.params().get('scope'), 'all');
    assert.equal(ui.get('#library-scope').value, 'all');
  }));
}
test('ordinary staff cannot route to another library', () => fixture('?stage=suggestion&scope=3', async ui => {
  assert.equal(ui.params().get('scope'), '2');
  assert.ok(ui.calls.filter(call => call.url.includes('/title-requests/queue')).every(call => JSON.parse(call.init.body).scope === '2'));
}, { role: 'staff' }));
test('inactive operational scope canonicalizes to the authorized default', () =>
  fixture('?stage=suggestion&scope=3', async ui => {
    assert.equal(ui.params().get('scope'), 'all');
    assert.equal(ui.get('#library-scope').value, 'all');
  }, { organizations: [systemOrganization, libraryOrganization(2, 'Library A'),
    libraryOrganization(3, 'Inactive library', false)] }));
test('invalid additional-copy subroute canonicalizes to Open', () =>
  fixture('?stage=additional_copies&scope=2&copyStatus=bad', async ui => {
    assert.equal(ui.params().get('copyStatus'), 'open');
    assert.equal(ui.get('[data-copy-status="open"]').getAttribute('aria-selected'), 'true');
  }));
test('Operations keeps its own session scope and clears unrelated queue route parameters', () =>
  fixture('?stage=operations&scope=3&copyStatus=closed', async ui => {
    assert.equal(ui.params().get('scope'), null);
    assert.equal(ui.params().get('copyStatus'), null);
    assert.equal(ui.get('#operations-scope').value, 'all');
    const entries = ui.dom.window.history.length;
    const scope = ui.get('#operations-scope');
    scope.value = '3'; scope.dispatchEvent(new ui.dom.window.Event('change'));
    await settle();
    assert.equal(ui.dom.window.history.length, entries);
    assert.equal(ui.params().get('stage'), 'operations');
    assert.equal(ui.params().get('scope'), null);
  }));
for (const exit of ['close', 'escape', 'search-Escape', 'top-level', 'back', 'sign-out']) {
  test(`new suggestion protects patron lookup draft on ${exit}`, () => fixture('?stage=suggestion&scope=2', async ui => {
    ui.get('[data-view="profile"]').click(); await settle();
    ui.get('[data-view="queue"]').click(); await settle();
    ui.get('#new-suggestion').click(); await settle();
    ui.edit('[aria-label="Patron barcode or name"]', 'Patron name');
    const activeUrl = ui.dom.window.location.href;
    if (exit === 'close') ui.get('#close-staff-suggestion').click();
    if (exit === 'escape') ui.get('#staff-suggestion-dialog').dispatchEvent(new ui.dom.window.Event('cancel', { cancelable: true }));
    if (exit === 'search-Escape') {
      const escape = new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      ui.get('[aria-label="Patron barcode or name"]').dispatchEvent(escape);
      assert.equal(escape.defaultPrevented, true, 'Native search clearing must wait for the draft decision');
      ui.get('[aria-label="Patron barcode or name"]').dispatchEvent(new ui.dom.window.KeyboardEvent('keyup', { key: 'Escape', bubbles: true, cancelable: true }));
    }
    if (exit === 'top-level') ui.get('[data-view="profile"]').click();
    if (exit === 'back') await ui.back();
    if (exit === 'sign-out') ui.get('#sign-out').click();
    await settle();
    assert.equal(ui.get('#staff-suggestion-dialog').open, true);
    assert.equal(ui.get('[aria-label="Patron barcode or name"]').value, 'Patron name');
    assert.equal(ui.dom.window.location.href, activeUrl);
    assert.equal(ui.confirms.length, 1);
  }));
}
test('operations guard different mutations while pending and uncertain', () => fixture('?stage=operations', async ui => {
  let reject;
  ui.setOperation(() => new Promise((resolve, fail) => { reject = fail; }));
  ui.get('#run-weekly-now').click();
  await until(() => reject, 'operation dispatched');
  ui.get('#run-weekly-now').click(); ui.get('#send-test-email').click();
  await settle();
  assert.equal(ui.calls.filter(postedCommand).length, 1);
  reject(new Error('Network disconnected')); await settle();
  ui.get('#send-test-email').click(); await settle();
  assert.equal(ui.calls.filter(postedCommand).length, 1);
  assert.match(ui.get('#app-status').textContent, /uncertain|unconfirmed/i);
}));
test('cross-library duplicate aligns the authorized detail and parent route', () => fixture('?stage=suggestion&scope=2', async ui => {
  ui.get('#new-suggestion').click(); await settle();
  const scope = ui.get('[aria-label="Servicing library"]');
  scope.value = '3'; scope.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
  ui.edit('[aria-label="Patron barcode or name"]', '20000000000001');
  ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
  await until(() => ui.get('.staff-suggestion-fields'), 'verified suggestion editor');
  ui.edit('.staff-suggestion-fields input[maxlength="500"]', 'Duplicate draft');
  ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
  await until(() => ui.get('.staff-suggestion-conflict button'), 'duplicate conflict');
  ui.allowDiscard();
  ui.get('.staff-suggestion-conflict button').click();
  await until(() => ui.get('#request-dialog').open, 'cross-library duplicate detail');
  assert.equal(ui.get('#staff-suggestion-dialog').open, false);
  assert.equal(ui.get('#library-scope').value, '3');
  assert.equal(ui.params().get('scope'), '3');
  assert.equal(ui.params().get('request'), id);
  assert.ok(ui.calls.some(call => call.url.includes(`/title-requests/${id}?scope=all`)));
}, { requestLibrary: 3 }));

test('pending and uncertain suggestion creation protect its submitted fields and navigation', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    ui.get('#new-suggestion').click(); await settle();
    const scope = ui.get('[aria-label="Servicing library"]');
    scope.value = '3'; scope.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
    ui.edit('[aria-label="Patron barcode or name"]', '20000000000001');
    ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => ui.get('.staff-suggestion-fields'), 'verified suggestion editor');
    ui.edit('.staff-suggestion-fields input[maxlength="500"]', 'Submitted draft');
    let reject;
    ui.setOperation(() => new Promise((resolve, fail) => { reject = fail; }));
    ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => reject, 'suggestion create dispatched');
    assert.equal(ui.get('#staff-suggestion-form').inert, true);
    ui.get('#close-staff-suggestion').click(); ui.get('#sign-out').click();
    assert.equal(ui.get('#staff-suggestion-dialog').open, true);
    assert.equal(ui.confirms.length, 0);
    reject(new Error('Connection lost')); await settle();
    ui.get('[data-view="profile"]').click();
    assert.equal(ui.get('#staff-suggestion-dialog').open, true);
    assert.equal(ui.get('#staff-suggestion-form').inert, true);
    ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(ui.calls.filter(call => call.url.endsWith('/suggestions')).length, 1);
    assert.ok(!ui.calls.some(call => call.url.endsWith('/sign-out')));
  }));
for (const status of [202, 400]) {
  test(`authoritative operations ${status} restores controls`, () => fixture('?stage=operations', async ui => {
    let resolve;
    ui.setOperation(() => new Promise(done => { resolve = done; }));
    ui.get('#run-workflow-now').click();
    await until(() => resolve, 'manual operation started');
    assert.equal(ui.get('#send-test-email').disabled, true);
    resolve(response(status, status === 202 ? queuedWorkflowAcknowledgement(new URL(
      ui.calls.find(postedCommand).url, 'https://localhost')) : { code: 'invalid_operation' }));
    await until(() => !ui.get('#send-test-email').disabled, 'authoritative outcome releases guard');
    assert.equal(ui.calls.filter(postedCommand).length, 1);
  }));
}
test('uncertain forced operation requires review and reuses its identity', () => fixture('?stage=operations', async ui => {
  ui.setOperation(() => { throw new Error('Connection lost'); });
  ui.get('#run-weekly-now').click(); await settle();
  const first = ui.calls.find(postedCommand);
  assert.equal(ui.get('#operations-outcome button'), null);
  ui.get('[data-view="profile"]').click(); await settle();
  ui.get('[data-view="operations"]').click(); await settle();
  assert.equal(ui.get('#send-test-email').disabled, true);
  await until(() => ui.get('#operations-outcome button'), 'review enables only the same operation retry');
  ui.setOperation(({ parsed }) => response(202, queuedWorkflowAcknowledgement(parsed)));
  ui.get('#operations-outcome button').click();
  await until(() => !ui.get('#send-test-email').disabled, 'safe retry confirmed');
  const posts = ui.calls.filter(postedCommand);
  assert.equal(posts.length, 2);
  assert.equal(new URL(posts[1].url, 'https://localhost').searchParams.get('operationId'),
    new URL(first.url, 'https://localhost').searchParams.get('operationId'));
}));

test('reload preserves an unresolved operation and retries only its recorded identity', () =>
  fixture('?stage=operations', async ui => {
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    assert.equal(ui.get('#send-test-email').disabled, true);
    assert.equal(ui.get('#run-weekly-now').disabled, true);
    await until(() => ui.get('#operations-outcome button'), 'current Operations reviewed after reload');
    ui.setOperation(({ parsed }) => response(202, queuedWorkflowAcknowledgement(parsed)));
    ui.get('#operations-outcome button').click();
    await until(() => !ui.get('#send-test-email').disabled, 'recorded operation resolved');
    const posts = ui.calls.filter(postedCommand);
    assert.equal(posts.length, 1);
    const query = new URL(posts[0].url, 'https://localhost').searchParams;
    assert.equal(query.get('organizationId'), '3');
    assert.equal(query.get('operationId'), '33333333-3333-4333-8333-333333333333');
    assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(operationStorageKey(ui.readStaff()))), query.get('operationId'));
  }, { retainedOperation: { path: '/api/asap/staff/workflow/weekly-summary/run-now?force=true',
    message: 'Weekly summary', scope: '3', operationId: '33333333-3333-4333-8333-333333333333' } }));

test('direct reload guards a lost Operations journal until the original command can be saved', () =>
  fixture('?stage=operations', async ui => {
    await until(() => ui.get('#operations-outcome button'), 'the retained command has been reviewed');
    const storage = ui.dom.window.sessionStorage, key = operationStorageKey(ui.readStaff());
    const original = JSON.parse(storage.getItem(key));
    storage.removeItem(key);
    const prototype = ui.dom.window.Storage.prototype, setItem = prototype.setItem;
    prototype.setItem = function (name, value) {
      if (name === key) throw new Error('Journal write unavailable');
      return setItem.call(this, name, value);
    };
    try {
      const unload = new ui.dom.window.Event('beforeunload', { cancelable: true });
      ui.dom.window.dispatchEvent(unload);
      assert.equal(unload.defaultPrevented, true);
      assert.match(ui.get('#operations-outcome').textContent, /original operation could not be saved/);
    } finally { prototype.setItem = setItem; }
    const unload = new ui.dom.window.Event('beforeunload', { cancelable: true });
    ui.dom.window.dispatchEvent(unload);
    assert.equal(unload.defaultPrevented, false);
    assert.deepEqual(JSON.parse(storage.getItem(key)), original);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
  }, { retainedOperation: { path: '/api/asap/staff/workflow/manual-runs', workflowReplay: true,
    message: 'Workflow run', scope: '3', operationId: '33333333-3333-4333-8333-333333333333' } }));

for (const [component, change] of [['email', { authenticationEmail: 'replacement@example.org' }],
  ['role', { role: 'admin' }], ['organization', { organizationId: 3 }]]) {
  for (const legacy of [true, false]) {
    test(`Operations ${legacy ? 'unverifiable legacy' : 'modern foreign'} recovery is inert after same-ID ${component} replacement`, () => {
      const original = { id: '20', tenantId: 'actor-tenant', authenticationEmail: 'original@example.org', role: 'super_admin', organizationId: 2 };
      const replacement = { ...original, ...change };
      const key = legacy ? `asap.staff.operation.${original.tenantId}.${original.id}` : operationStorageKey(original);
      const raw = JSON.stringify({ path: '/api/asap/staff/workflow/weekly-summary/run-now?force=true',
        message: 'Original forced summary', scope: '2', operationId: '33333333-3333-4333-8333-333333333333',
        ...(legacy ? {} : { actorKey: actorKey(original) }) });
      return fixture('?stage=operations', async ui => {
        for (const selector of ['#run-workflow-now', '#run-weekly-now', '#send-test-email']) {
          assert.equal(ui.get(selector).disabled, false, `${component} replacement cannot inherit the command guard`);
        }
        assert.equal(ui.get('#operations-outcome').hidden, true);
        assert.equal(ui.get('#operations-outcome button'), null);
        ui.get('#refresh-operations').click(); await settle();
        assert.equal(ui.get('#operations-outcome button'), null, 'current review cannot claim foreign recovery');
        assert.equal(ui.calls.filter(postedCommand).length, 0);
        ui.setOperation(({ parsed }) => response(202, queuedWorkflowAcknowledgement(parsed)));
        ui.get('#run-workflow-now').click();
        await until(() => ui.calls.some(postedCommand) && !ui.get('#send-test-email').disabled,
          'replacement can complete its own operation');
        assert.equal(ui.dom.window.sessionStorage.getItem(key), raw, 'own command cleanup preserves foreign/legacy evidence');
      }, { staff: replacement, storage: new Map([[key, raw]]) });
    });
  }
}

function protectedUnload(ui) {
  const event = new ui.dom.window.Event('beforeunload', { cancelable: true });
  ui.dom.window.dispatchEvent(event);
  return event.defaultPrevented;
}

const profileStaff = { notificationEmail: 'primary@example.org', weeklyActionSummaryEmail: 'weekly@example.org',
  weeklyActionSummaryEnabled: true, purchaseReminderDefault: false,
  additionalCopyReminderDefault: true, defaultMineUnclaimedFilter: false };

for (const exit of ['top-level', 'back', 'forward', 'sign-out']) {
  test(`Profile draft protects ${exit} and accepted discard resets the form`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      ui.get('[data-view="profile"]').click(); await settle();
      if (exit === 'forward') {
        ui.get('[data-view="queue"]').click(); await settle(); await ui.back();
      }
      ui.edit('#weekly-email', 'draft@example.org');
      const currentUrl = ui.dom.window.location.href;
      assert.equal(protectedUnload(ui), true);
      const leave = async () => {
        if (exit === 'top-level') ui.get('[data-view="queue"]').click();
        if (exit === 'back') await ui.back();
        if (exit === 'forward') await ui.forward();
        if (exit === 'sign-out') ui.get('#sign-out').click();
        await settle();
      };
      await leave();
      assert.equal(ui.dom.window.location.href, currentUrl);
      assert.equal(ui.get('#profile-view').hidden, false);
      assert.equal(ui.get('#weekly-email').value, 'draft@example.org');
      assert.equal(ui.confirms.length, 1);
      assert.ok(!ui.calls.some(call => call.url.endsWith('/sign-out')));
      ui.allowDiscard(); await leave();
      assert.equal(protectedUnload(ui), false);
      if (exit === 'sign-out') {
        assert.equal(ui.get('#workspace').hidden, true);
      } else {
        assert.equal(ui.params().get('stage'), 'suggestion');
        ui.get('[data-view="profile"]').click(); await settle();
        assert.equal(ui.get('#weekly-email').value, 'weekly@example.org');
      }
    }, { staff: profileStaff }));
}

for (const selector of ['#weekly-email', '#weekly-enabled', '#purchase-default', '#additional-copy-default', '#mine-default']) {
  test(`returning Profile ${selector} to its baseline clears the draft`, () =>
    fixture('?stage=profile', async ui => {
      const control = ui.get(selector);
      const original = control.type === 'checkbox' ? control.checked : control.value;
      if (control.type === 'checkbox') control.checked = !original;
      else ui.edit(selector, 'other@example.org');
      control.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      assert.equal(protectedUnload(ui), true);
      if (control.type === 'checkbox') control.checked = original;
      else ui.edit(selector, original);
      control.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      assert.equal(protectedUnload(ui), false);
      ui.get('[data-view="queue"]').click(); await settle();
      assert.equal(ui.confirms.length, 0);
      assert.equal(ui.get('#profile-view').hidden, true);
    }, { staff: profileStaff }));
}

const submitProfile = ui => ui.get('#profile-form').dispatchEvent(
  new ui.dom.window.Event('submit', { cancelable: true }));

for (const [preference, selector] of [
  ['automaticAssignmentEmailEnabled', '#automatic-assignment-email-enabled'],
  ['newPatronRequestEmailEnabled', '#new-patron-request-email-enabled']
]) {
  test(`Profile Keep editing during cached Queue review retains the version before a concurrent ${preference} opt-out`, () =>
    fixture('?stage=suggestion', async ui => {
      await until(() => ui.get('.grid-open'), 'Queue loaded');
      ui.get('[data-view="profile"]').click();
      await until(() => !ui.get('#profile-view').hidden, 'Profile opened');
      const review = Promise.withResolvers(), save = Promise.withResolvers();
      let reviewing = false;
      ui.setStaff({ version: 'AAAAAAAAAAI=', [preference]: false });
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/session') && !reviewing) {
          reviewing = true;
          return review.promise;
        }
        if (pathname.endsWith('/profile')) return save.promise;
      });
      require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, () => null);
      ui.get('[data-view="queue"]').click();
      await until(() => reviewing, 'Session review pending');
      assert.equal(ui.get(selector).checked, true);
      ui.get('#purchase-default').click();
      review.resolve(response(200, { authenticated: true, accessAllowed: true, staff: ui.readStaff(), antiforgeryToken: 'token' }));
      await until(() => ui.get('#confirmation-dialog')?.open, 'New draft requires consent');
      const keep = ui.get('#confirmation-dialog .secondary-button');
      assert.equal(keep.textContent, 'Keep editing');
      keep.click();
      assert.equal(ui.params().get('stage'), 'profile');
      assert.equal(ui.get(selector).checked, true);
      assert.equal(ui.get('#purchase-default').checked, true);
      assert.equal(protectedUnload(ui), true);
      assert.equal(staffWrites(ui).length, 0);
      ui.get('#profile-form button[type=submit]').click();
      await until(() => staffWrites(ui).length, 'Profile submitted');
      const writes = staffWrites(ui);
      assert.deepEqual(writes.map(call => call.url), ['/api/asap/staff/profile']);
      assert.deepEqual(JSON.parse(writes[0].init.body), {
        version: 'AAAAAAAAAAE=', newPatronRequestEmailEnabled: true, automaticAssignmentEmailEnabled: true,
        weeklyActionSummaryEmail: 'weekly@example.org', weeklyActionSummaryEnabled: true,
        purchaseReminderDefault: true, additionalCopyReminderDefault: true, defaultMineUnclaimedFilter: false
      });
      save.resolve(response(409, { code: 'stale_version', message: 'The profile changed. Review the latest values before saving again.' }));
      await until(() => /profile changed/.test(ui.get('#app-status').textContent), 'Conflict reviewed');
      assert.equal(staffWrites(ui).length, 1);
      assert.equal(ui.get(selector).checked, false);
      assert.equal(ui.get('#purchase-default').checked, false);
      assert.equal(protectedUnload(ui), false);
    }, { role: 'staff', staff: { ...profileStaff, organizationName: 'Library A', tenantId: actorTenant,
      authenticationEmail: 'staff@example.org', userPrincipalName: 'staff@example.org', version: 'AAAAAAAAAAE=',
      newPatronRequestEmailEnabled: true, automaticAssignmentEmailEnabled: true } }));
}

test('Profile save is single-flight, guards navigation, and establishes the refreshed staff baseline', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    ui.get('[data-view="profile"]').click(); await settle();
    ui.edit('#weekly-email', 'saved@example.org');
    let resolve;
    ui.setApi(({ pathname }) => pathname.endsWith('/profile')
      ? new Promise(done => { resolve = done; }) : undefined);
    submitProfile(ui); submitProfile(ui);
    await until(() => resolve, 'profile mutation dispatched');
    assert.equal(ui.calls.filter(call => call.url.endsWith('/profile')).length, 1);
    assert.ok([...ui.get('#profile-form').querySelectorAll('input, button[type="submit"]')].every(control => control.disabled));
    assert.equal(protectedUnload(ui), true);
    const currentUrl = ui.dom.window.location.href;
    await ui.back(); ui.get('[data-view="queue"]').click(); ui.get('#sign-out').click(); await settle();
    assert.equal(ui.dom.window.location.href, currentUrl);
    assert.equal(ui.confirms.length, 0);
    assert.equal(ui.get('#weekly-email').value, 'saved@example.org');
    // A concurrent preference change in the session must win over the older POST result.
    const posted = { ...ui.readStaff(), version: 'actor-v2', weeklyActionSummaryEmail: 'saved@example.org' };
    ui.setStaff({ ...posted, version: 'actor-v3', purchaseReminderDefault: true });
    resolve(response(200, { staff: posted }));
    await until(() => /Profile saved\./.test(ui.get('#app-status').textContent), 'profile saved');
    assert.equal(ui.get('#purchase-default').checked, true);
    assert.equal(protectedUnload(ui), false);
    assert.equal(ui.get('#weekly-email').disabled, false);
    ui.get('[data-view="queue"]').click(); await settle();
    assert.equal(ui.confirms.length, 0);
  }, { staff: profileStaff }));

test('definite Profile failure preserves the editable draft and does not announce a save', () =>
  fixture('?stage=profile', async ui => {
    ui.edit('#weekly-email', 'draft@example.org');
    ui.setApi(({ pathname }) => pathname.endsWith('/profile')
      ? response(400, { message: 'Invalid email' }) : undefined);
    submitProfile(ui); await settle();
    assert.equal(ui.get('#weekly-email').value, 'draft@example.org');
    assert.equal(ui.get('#weekly-email').disabled, false);
    assert.equal(protectedUnload(ui), true);
    assert.match(ui.get('#app-status').textContent, /Invalid email/);
    ui.get('[data-view="queue"]').click(); await settle();
    assert.equal(ui.params().get('stage'), 'profile');
  }, { staff: profileStaff }));

test('stale Profile save prefers authoritative staff values and the current rowversion without claiming success', () =>
  fixture('?stage=profile', async ui => {
    ui.edit('#weekly-email', 'discarded@example.org');
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/profile')) return undefined;
      ui.setStaff({ version: 'actor-v3', weeklyActionSummaryEmail: 'authoritative@example.org' });
      return response(409, { code: 'stale_version', message: 'Profile changed. Review current values.' });
    });
    submitProfile(ui); await until(() => ui.get('#weekly-email').value === 'authoritative@example.org', 'conflict refreshed');
    assert.match(ui.get('#app-status').textContent, /Profile changed/);
    assert.equal(protectedUnload(ui), false, 'authoritative conflict refresh replaces the rejected draft');
    ui.setApi(({ pathname, init }) => pathname.endsWith('/profile')
      ? response(400, { message: 'Stopped after version inspection' }) : undefined);
    submitProfile(ui); await settle();
    const posts = ui.calls.filter(call => call.url.endsWith('/profile'));
    assert.equal(JSON.parse(posts[0].init.body).version, 'actor-v1');
    assert.equal(JSON.parse(posts[1].init.body).version, 'actor-v3');
  }, { staff: profileStaff }));

test('uncertain Profile save cannot retry or discard until explicit authoritative review', () =>
  fixture('?stage=profile', async ui => {
    ui.edit('#weekly-email', 'committed@example.org');
    ui.setApi(({ pathname }) => {
      if (!pathname.endsWith('/profile')) return undefined;
      ui.setStaff({ version: 'actor-v2', weeklyActionSummaryEmail: 'committed@example.org' });
      throw new Error('Response lost after commit');
    });
    submitProfile(ui); await until(() => !ui.get('#profile-refresh').hidden, 'uncertain profile recovery');
    assert.match(ui.get('#app-status').textContent, /could not be confirmed/);
    assert.equal(protectedUnload(ui), true);
    submitProfile(ui); ui.get('[data-view="queue"]').click(); await settle();
    assert.equal(ui.calls.filter(call => call.url.endsWith('/profile')).length, 1);
    assert.equal(ui.params().get('stage'), 'profile');
    ui.get('#profile-refresh').click(); await settle();
    assert.equal(ui.get('#profile-refresh').hidden, false, 'declined reload retains unresolved state');
    ui.allowDiscard(); ui.get('#profile-refresh').click();
    await until(() => ui.get('#profile-refresh').hidden, 'authoritative profile reviewed');
    assert.equal(ui.get('#weekly-email').value, 'committed@example.org');
    assert.equal(protectedUnload(ui), false);
  }, { staff: profileStaff }));

async function previewBulk(ui, scope = '2') {
  ui.get('#bulk-delete-closed').click(); await until(() => ui.get('#bulk-delete-dialog').open, 'bulk dialog opened');
  ui.get('#bulk-delete-scope').value = scope;
  ui.get('#bulk-delete-preview').click();
  await until(() => ui.get('#bulk-delete-items li'), 'bulk population previewed');
  ui.edit('#bulk-delete-confirmation', 'DELETE');
}

test('active bulk deletion rejects Back, top-level navigation, close, Sign out, and beforeunload', () =>
  fixture('?stage=profile', async ui => {
    ui.get('[data-view="queue"]').click(); await settle();
    ui.get('[data-status="closed"]').click(); await settle();
    await previewBulk(ui);
    let resolve;
    ui.setApi(({ init }) => init.method === 'DELETE' ? new Promise(done => { resolve = done; }) : undefined);
    ui.get('#bulk-delete-execute').click(); await until(() => resolve, 'delete dispatched');
    const currentUrl = ui.dom.window.location.href;
    assert.equal(protectedUnload(ui), true);
    await ui.back();
    ui.get('[data-view="profile"]').click(); ui.get('#sign-out').click(); ui.get('#bulk-delete-close').click();
    await settle();
    assert.equal(ui.dom.window.location.href, currentUrl);
    assert.equal(ui.get('#queue-view').hidden, false);
    assert.equal(ui.get('#bulk-delete-dialog').open, true);
    assert.ok(!ui.calls.some(call => call.url.endsWith('/sign-out')));
    resolve(response(200, { deleted: true }));
    await until(() => /Both Closed views were refreshed/.test(ui.get('#bulk-delete-summary').textContent), 'batch completed');
    assert.match(ui.get('#bulk-delete-results').textContent, /Confirmed deleted: 1 of 1/);
    assert.equal(protectedUnload(ui), false);
  }, { status: 'closed' }));

for (const exit of ['back', 'top-level']) {
  test(`non-submitting Bulk Delete preview closes cleanly on ${exit}`, () =>
    fixture('?stage=profile', async ui => {
      ui.get('[data-view="queue"]').click(); await settle(); ui.get('[data-status="closed"]').click(); await settle();
      await previewBulk(ui);
      if (exit === 'back') await ui.back();
      else ui.get('[data-view="profile"]').click();
      await settle();
      assert.equal(ui.get('#bulk-delete-dialog').open, false);
      assert.equal(ui.get('#bulk-delete-items').childElementCount, 0);
      assert.equal(ui.get('#bulk-delete-confirmation').value, '');
      ui.get('#bulk-delete-execute').dispatchEvent(new ui.dom.window.Event('click'));
      assert.equal(ui.calls.filter(call => call.init.method === 'DELETE').length, 0);
      assert.equal(protectedUnload(ui), false);
    }, { status: 'closed' }));
}

test('bulk completion aligns the selected scope with its URL and refreshes both Closed lists', () =>
  fixture('?stage=closed&scope=2', async ui => {
    await previewBulk(ui, '3');
    ui.get('#bulk-delete-execute').click();
    await until(() => /Both Closed views were refreshed/.test(ui.get('#bulk-delete-summary').textContent), 'closed refresh finished');
    assert.equal(ui.params().get('scope'), '3');
    assert.equal(ui.get('#library-scope').value, '3');
    ui.get('#bulk-delete-close').click(); ui.get('[data-view="additional-copies"]').click(); await settle();
    assert.equal(ui.params().get('copyStatus'), 'closed');
    assert.ok(ui.calls.some(call => call.url.includes('/additional-copies?scope=3&status=closed')));
  }, { status: 'closed', requestLibrary: 3 }));

test('completed bulk deletion cannot overwrite an unrelated route during its refresh', () =>
  fixture('?stage=closed&scope=2', async ui => {
    await previewBulk(ui);
    let resolveRefresh;
    ui.setApi(({ pathname, init }) => pathname.endsWith('/title-requests/queue') && init.method === 'POST'
      ? new Promise(done => { resolveRefresh = done; }) : undefined);
    ui.get('#bulk-delete-execute').click(); await until(() => resolveRefresh, 'completion refresh pending');
    ui.get('[data-view="profile"]').click(); await settle();
    const currentUrl = ui.dom.window.location.href;
    assert.equal(ui.get('#bulk-delete-dialog').open, false);
    resolveRefresh(response(200, { scope: '2', items: [], organizations: [] })); await settle();
    assert.equal(ui.params().get('stage'), 'profile');
    assert.equal(ui.dom.window.location.href, currentUrl);
    assert.equal(document.activeElement, ui.get('#profile-title'));
    assert.equal(ui.get('#bulk-delete-results').childElementCount, 0);
  }, { status: 'closed' }));

for (const loss of ['session', 'access']) {
  test(`bulk ${loss} loss preserves attempted and not-attempted ledger without retry`, () =>
    fixture('?stage=closed&scope=2', async ui => {
      await previewBulk(ui);
      ui.setApi(({ init }) => init.method === 'DELETE'
        ? response(loss === 'session' ? 401 : 403, { code: 'staff_session_invalid', accessAllowed: false }) : undefined);
      ui.get('#bulk-delete-execute').click();
      await until(() => ui.get('#workspace').hidden, 'access loss signed out');
      const ledger = ui.get('#signed-out-message').textContent;
      assert.match(ledger, /Attempted: 1/);
      assert.match(ledger, /forbidden\/out of scope/);
      assert.match(ledger, /not attempted/);
      assert.equal(ui.calls.filter(call => call.init.method === 'DELETE').length, 1);
      assert.equal(ui.get('#bulk-delete-dialog').open, false);
    }, { status: 'closed', copyItems: [{ id: '9007199254740994', type: 'additional_copy',
      version: 'copy-v1', status: 'closed', libraryOrgId: 2, libraryOrgName: 'Library A', title: 'Copy' }] }));
}

const actorTenant = '11111111-1111-4111-8111-111111111111';
const actorA = { id: '20', tenantId: actorTenant, authenticationEmail: 'a@example.org', role: 'super_admin', organizationId: 1 };
const copyStorageKey = staff => `asap.staff.unconfirmedCopyCreation.${encodeURIComponent(actorKey(staff))}`;
const submitCopy = ui => ui.get('#additional-copy-create-form').dispatchEvent(
  new ui.dom.window.Event('submit', { cancelable: true }));
async function openCopyPreview(ui) {
  [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Additional copy').click();
  await until(() => ui.get('#additional-copy-create-dialog').open, 'additional-copy preview opened');
}

for (const exit of ['back', 'top-level', 'parent-close']) {
  test(`Additional Copy child and parent discard their transient context on ${exit}`, () =>
    fixture('?stage=pending_hold&scope=2', async ui => {
      await ui.open(); await openCopyPreview(ui);
      const form = ui.get('#additional-copy-create-form');
      if (exit === 'back') await ui.back();
      if (exit === 'top-level') ui.get('[data-view="profile"]').click();
      if (exit === 'parent-close') ui.get('#close-request').click();
      await settle();
      assert.equal(ui.get('#additional-copy-create-dialog').open, false);
      assert.equal(ui.get('#request-dialog').open, false);
      assert.equal(ui.get('#request-dialog-body').childElementCount, 0);
      assert.equal(ui.get('#additional-copy-create-summary').textContent, '');
      assert.equal(form.querySelector('button[type="submit"]').disabled, true);
      submitCopy(ui); await settle();
      assert.ok(!ui.calls.some(call => call.init.method === 'POST' && call.url.endsWith('/additional-copy')));
      assert.equal(ui.params().has('request'), false);
    }, { status: 'pending_hold', staff: actorA }));
}

test('closing only the Additional Copy preview returns focus to its live parent action', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    await openCopyPreview(ui);
    ui.get('#cancel-additional-copy').click(); await settle();
    assert.equal(ui.get('#request-dialog').open, true);
    assert.equal(ui.get('#additional-copy-create-dialog').open, false);
    assert.equal(document.activeElement, actionButton('Additional copy'));
  }, { status: 'pending_hold', staff: actorA }));

test('Additional Copy submission blocks departure; unresolved creation safely closes on navigation and survives reload', async () => {
  const storage = new Map();
  await fixture('?stage=pending_hold&scope=2', async ui => {
    await ui.open(); await openCopyPreview(ui);
    let reject;
    ui.setApi(({ pathname, init }) => pathname.endsWith('/additional-copy') && init.method === 'POST'
      ? new Promise((done, fail) => { reject = fail; }) : undefined);
    submitCopy(ui); await until(() => reject, 'copy submission pending');
    const currentUrl = ui.dom.window.location.href;
    await ui.back(); ui.get('[data-view="profile"]').click(); ui.get('#cancel-additional-copy').click(); await settle();
    assert.equal(ui.dom.window.location.href, currentUrl);
    assert.equal(ui.get('#additional-copy-create-dialog').open, true);
    reject(new Error('Creation response lost'));
    await until(() => /could not be confirmed/.test(ui.get('#app-status').textContent), 'uncertain creation recorded');
    ui.get('[data-view="profile"]').click(); await settle();
    assert.equal(ui.get('#additional-copy-create-dialog').open, false);
    assert.equal(ui.get('#request-dialog').open, false);
    assert.ok(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)));
    submitCopy(ui); await settle();
    assert.equal(ui.calls.filter(call => call.init.method === 'POST' && call.url.endsWith('/additional-copy')).length, 1);
  }, { status: 'pending_hold', staff: actorA, storage });
  await fixture('?stage=additional_copies&scope=2', async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, false);
    assert.match(ui.get('#additional-copy-create-review-summary').textContent, /BIB 9001/);
    const saved = JSON.parse(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)));
    const { recordId, emailPurchaseReminder, actorKey: savedActorKey, ...source } = saved;
    assert.deepEqual(source, { libraryOrgId: 2, bibid: 9001, sourceId: id, version: 'v1' });
    assert.equal(savedActorKey, actorKey(actorA));
    assert.equal(emailPurchaseReminder, false);
    assert.match(recordId, /^[0-9a-f-]{36}$/i);
  }, { staff: actorA, storage });
});

test('Additional Copy recovery survives A sign-out, cannot affect or be cleared by B, and restores when A returns', async () => {
  const storage = new Map();
  await fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    await openCopyPreview(ui);
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/additional-copy') && init.method === 'POST') throw new Error('Response lost');
    });
    submitCopy(ui); await until(() => /could not be confirmed/.test(ui.get('#app-status').textContent), 'A unresolved creation');
    ui.get('#sign-out').click(); await until(() => ui.get('#workspace').hidden, 'A signed out');
    assert.ok(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)));
  }, { status: 'pending_hold', staff: actorA, storage });
  const original = storage.get(copyStorageKey(actorA));
  await fixture(`?stage=pending_hold&scope=3&request=${id}`, async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, true);
    ui.get('#additional-copy-create-review-done').click();
    await openCopyPreview(ui);
    ui.setApi(({ pathname, init }) => pathname.endsWith('/additional-copy') && init.method === 'POST'
      ? response(200, { committed: true, additionalCopyRequestId: '71', finalStatus: 'open',
        additionalCopyRequest: { id: '71', status: 'open', version: 'copy-v1' } }) : undefined);
    submitCopy(ui); await until(() => !ui.get('#additional-copy-create-dialog').open, 'B ordinary creation completed');
    assert.equal(ui.calls.filter(call => call.init.method === 'POST' && call.url.endsWith('/additional-copy')).length, 1);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), original);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey({ ...actorA, id: '21' })), null);
  }, { status: 'pending_hold', staff: { ...actorA, id: '21' }, requestLibrary: 3, storage });
  await fixture('?stage=additional_copies&scope=2', async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, false);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), original);
  }, { staff: actorA, storage });
});

test('Additional Copy recovery is isolated across tenants even with the same StaffUser ID', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, true);
    await openCopyPreview(ui);
    assert.ok(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)));
  }, { status: 'pending_hold', staff: { ...actorA, tenantId: '22222222-2222-4222-8222-222222222222' },
    storage: new Map([[copyStorageKey(actorA), JSON.stringify({ actorKey: actorKey(actorA), libraryOrgId: 2,
      bibid: 9001, sourceId: id, version: 'v1' })]]) }));

for (const saved of ['{broken', '{}', JSON.stringify({ libraryOrgId: 2, bibid: 9001, sourceId: '0', version: 'v1' }),
  JSON.stringify({ libraryOrgId: 2, bibid: 9001, sourceId: id, version: '' })]) {
  const withActorEvidence = () => {
    try { return JSON.stringify({ actorKey: actorKey(actorA), ...JSON.parse(saved) }); }
    catch { return saved; }
  };
  test(`malformed Additional Copy recovery is ignored (${saved})`, () =>
    fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
      assert.equal(ui.get('#additional-copy-create-review').hidden, true);
      await openCopyPreview(ui);
    }, { status: 'pending_hold', staff: actorA, storage: new Map([[copyStorageKey(actorA), withActorEvidence()]]) }));
}

for (const [component, change] of [['email', { authenticationEmail: 'replacement@example.org' }],
  ['role', { role: 'admin' }], ['organization', { organizationId: 3 }]]) {
  test(`Additional Copy same-ID ${component} replacement cannot adopt, acknowledge or overwrite prior recovery`, async () => {
    const original = { ...actorA, role: 'staff', organizationId: 2 };
    const storage = new Map();
    await fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
      await openCopyPreview(ui);
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/additional-copy') && init.method === 'POST') throw new Error('Original response lost');
      });
      submitCopy(ui); await until(() => /could not be confirmed/.test(ui.get('#app-status').textContent), 'original uncertain create');
    }, { status: 'pending_hold', staff: original, storage });
    const key = copyStorageKey(original), raw = storage.get(key);
    const replacement = { ...original, ...change }, replacementKey = copyStorageKey(replacement);
    assert.notEqual(replacementKey, key);
    await fixture(`?stage=pending_hold&scope=${replacement.organizationId}&request=${id}`, async ui => {
      assert.equal(ui.get('#additional-copy-create-review').hidden, true);
      ui.get('#additional-copy-create-review-done').click(); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, 0, 'foreign acknowledgement cannot dispatch');
      await openCopyPreview(ui);
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/additional-copy') && init.method === 'POST') throw new Error('Replacement response lost');
      });
      submitCopy(ui); await until(() => /could not be confirmed/.test(ui.get('#app-status').textContent), 'replacement creates its own recovery');
      assert.equal(ui.dom.window.sessionStorage.getItem(key), raw);
      const own = JSON.parse(ui.dom.window.sessionStorage.getItem(replacementKey));
      assert.equal(own.actorKey, actorKey(replacement)); assert.equal(own.version, 'replacement-v2');
      assert.equal(ui.calls.filter(postedCommand).length, 1);
    }, { status: 'pending_hold', staff: replacement, requestLibrary: replacement.organizationId,
      request: { version: 'replacement-v2' }, storage });
    assert.equal(storage.get(key), raw);
  });
}

test('Additional Copy tenant/staff-only legacy evidence cannot block or be claimed by the current actor', () => {
  const legacyKey = `asap.staff.unconfirmedCopyCreation.${actorA.tenantId}.${actorA.id}`;
  const raw = JSON.stringify({ libraryOrgId: 2, bibid: 9001, sourceId: id, version: 'v1' });
  return fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, true);
    ui.get('#additional-copy-create-review-done').click(); await openCopyPreview(ui);
    assert.equal(ui.calls.filter(postedCommand).length, 0);
    assert.equal(ui.dom.window.sessionStorage.getItem(legacyKey), raw);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), null);
  }, { status: 'pending_hold', staff: actorA, storage: new Map([[legacyKey, raw]]) });
});

test('Additional Copy exact actor restores after display, version and reminder preference revisions', async () => {
  const raw = JSON.stringify({ actorKey: actorKey(actorA), libraryOrgId: 2, bibid: 9001,
    sourceId: id, version: 'captured-v1', emailPurchaseReminder: true, recordId: 'original-record' });
  const revised = { ...actorA, displayName: 'Revised', version: 'actor-v2', purchaseReminderDefault: false };
  const storage = new Map([[copyStorageKey(actorA), raw]]);
  await fixture('?stage=additional_copies&scope=2', async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, false);
    assert.equal(ui.get('#additional-copy-create-review-done').disabled, false);
    ui.get('#additional-copy-create-review-done').click();
    assert.equal(ui.get('#additional-copy-create-review').hidden, true);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(revised)), raw);
  }, { staff: revised, storage });
  await fixture('?stage=additional_copies&scope=2', async ui => {
    assert.equal(ui.get('#additional-copy-create-review').hidden, false, 'fresh owner still requires fresh acknowledgement');
    assert.match(ui.get('#additional-copy-create-review-summary').textContent, /BIB 9001/);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), raw);
  }, { staff: { ...revised, displayName: 'Revised again', version: 'actor-v3' }, storage });
});

test('obsolete global Additional Copy marker is inert and preserved without claiming ownership', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    await openCopyPreview(ui);
    assert.equal(ui.get('#additional-copy-create-review').hidden, true);
    assert.equal(ui.dom.window.sessionStorage.getItem('asap.staff.unconfirmedCopyCreation'),
      JSON.stringify({ libraryOrgId: 2, bibid: 9001, sourceId: id, version: 'v1' }));
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), null);
  }, { status: 'pending_hold', staff: actorA, storage: new Map([['asap.staff.unconfirmedCopyCreation',
    JSON.stringify({ libraryOrgId: 2, bibid: 9001, sourceId: id, version: 'v1' })]]) }));

for (const kind of ['action-choice', 'assignment', 'pickup', 'hold-resolution']) {
  test(`${kind} draft is guarded and accepted navigation removes the form and its stale submit`, () =>
    fixture(`?stage=${kind === 'pickup' ? 'pending_hold' : 'suggestion'}&scope=2&request=${id}`, async ui => {
      let form;
      if (kind === 'action-choice') {
        [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Reject').click();
        await until(() => ui.get('.action-choice select')?.options.length === 3, 'action choices loaded');
        form = ui.get('.action-choice'); ui.edit('.action-choice select', '2');
      }
      if (kind === 'assignment') {
        [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Assign').click();
        await until(() => ui.get('.inline-form'), 'assignment loaded');
        form = ui.get('.inline-form'); ui.edit('.inline-form select', '21');
      }
      if (kind === 'pickup') {
        [...document.querySelectorAll('.action-bar button')].find(button => button.textContent.trim() === 'Pickup').click();
        await until(() => ui.get('.inline-form'), 'pickup loaded');
        form = ui.get('.inline-form'); ui.edit('.inline-form select', '102');
      }
      if (kind === 'hold-resolution') {
        form = ui.get('.resolution-form'); ui.edit('.resolution-form textarea[required]', 'Unsaved evidence');
      }
      const currentUrl = ui.dom.window.location.href;
      ui.get('[data-view="profile"]').click(); await settle();
      assert.equal(ui.dom.window.location.href, currentUrl);
      assert.equal(ui.get('#request-dialog').open, true);
      assert.equal(protectedUnload(ui), true);
      ui.allowDiscard(); ui.get('[data-view="profile"]').click(); await settle();
      assert.equal(ui.params().get('stage'), 'profile');
      assert.equal(ui.get('#request-dialog-body').childElementCount, 0);
      assert.equal(form.isConnected, false);
      const before = ui.calls.filter(postedCommand).length;
      form.dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true })); await settle();
      assert.equal(ui.calls.filter(postedCommand).length, before);
    }, { status: kind === 'pickup' ? 'pending_hold' : 'suggestion', holdOperation: kind === 'hold-resolution'
      ? { id: '71', version: 'op-v1', state: 'outcome_unknown', phase: 'acquired', canResolveNotPerformed: true }
      : null }));
}

const actionButton = (label, root = document.querySelector('.action-bar')) => {
  const button = [...root.querySelectorAll('button')].find(item => item.textContent.trim() === label);
  assert.ok(button, `${label} is available`);
  return button;
};
const requestMutations = ui => ui.calls.filter(call => (postedCommand(call) || call.init.method === 'DELETE') &&
  !call.url.endsWith('/pickup-options'));
function approveTitleClaim(ui) {
  const panel = ui.get('.action-choice');
  assert.ok(panel, 'Title Claim opens its inline review.');
  assert.equal(ui.get('#request-action-confirmation-title').textContent, 'Claim request');
  panel.querySelector('button[type="submit"]').click();
  return panel;
}
const submitForm = (ui, form) => form.dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
async function openInlineDraft(ui, action, label) {
  actionButton(action).click();
  await until(() => ui.get(`select[aria-label="${label}"]`), `${action} form loaded`);
  return ui.get(`select[aria-label="${label}"]`).closest('form');
}
const assignmentLabel = 'Assign to staff member';
const pickupLabel = 'Preferred pickup branch';
const copyAssignmentLabel = 'Assign additional-copy task';
const blockedDraftMessage = /finish or cancel the current request changes/i;

for (const action of ['Claim', 'Unclaim', 'Clear claim']) {
  test(`dirty title assignment blocks ${action} without a confirmation`, () =>
    fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
      const form = await openInlineDraft(ui, 'Assign', assignmentLabel);
      ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
      ui.allowDiscard(); actionButton(action).click(); await settle();
      assert.equal(requestMutations(ui).length, 0);
      assert.equal(form.isConnected, true);
      assert.equal(form.querySelector('select').value, '21');
      assert.equal(ui.get('.action-choice'), null, 'the active assignment keeps a second Claim review closed');
      assert.equal(ui.get('.action-bar').hidden, true);
      assert.equal(ui.confirms.length, 0);
    }, { request: { claimedByStaffUserId: action === 'Claim' ? null : action === 'Unclaim' ? '20' : '22' } }));
}

test('dirty title assignment submits only its own draft and the authoritative render starts clean', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    submitForm(ui, form);
    await until(() => !form.isConnected, 'authoritative assignment render');
    assert.deepEqual(JSON.parse(requestMutations(ui)[0].init.body), { version: 'v1', assigneeId: '21' });
    assert.equal(requestMutations(ui).length, 1);
    assert.equal(protectedUnload(ui), false);
    const reopened = await openInlineDraft(ui, 'Assign', assignmentLabel);
    assert.equal(reopened.querySelector('select').value, '20');
    assert.equal(protectedUnload(ui), false);
    submitForm(ui, form); await settle();
    assert.equal(requestMutations(ui).length, 1, 'the consumed form cannot submit again');
  }));

test('editor Save and assignment submission each preserve the competing dirty draft', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    ui.edit('.edit-form input', 'Unsaved title');
    submitForm(ui, ui.get('.edit-form')); await settle();
    assert.match(ui.get('#app-status').textContent, blockedDraftMessage);
    submitForm(ui, form); await settle();
    assert.match(ui.get('#app-status').textContent, /save or revert/i);
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(form.querySelector('select').value, '21');
    assert.equal(ui.get('.edit-form input').value, 'Unsaved title');
    ui.edit('.edit-form input', 'Saved title');
    submitForm(ui, form);
    await until(() => !form.isConnected, 'assignment consumes its draft after editor returns to baseline');
    assert.equal(requestMutations(ui).length, 1);
  }));

for (const finish of ['baseline', 'cancel', 'clean']) {
  test(`${finish} title assignment permits Claim`, () =>
    fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
      const opener = actionButton('Assign');
      const form = await openInlineDraft(ui, 'Assign', assignmentLabel);
      if (finish !== 'clean') ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
      if (finish === 'baseline') ui.edit(`select[aria-label="${assignmentLabel}"]`, '20');
      if (finish === 'cancel') {
        actionButton('Cancel', form).click();
        assert.equal(form.isConnected, false);
        assert.equal(document.activeElement, opener);
      } else {
        actionButton('Cancel', form).click();
        assert.equal(form.isConnected, false, 'clean or baseline assignment is explicitly closed before another action');
      }
      assert.equal(protectedUnload(ui), false);
      actionButton('Claim').click();
      approveTitleClaim(ui);
      await until(() => requestMutations(ui).length === 1, 'clean assignment permits Claim');
      assert.ok(requestMutations(ui)[0].url.endsWith('/claim'));
      assert.equal(ui.confirms.length, 0);
    }));
}

test('assignment keeps one active draft until Cancel and submits only the deliberately reopened form', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    const opener = actionButton('Assign');
    const first = await openInlineDraft(ui, 'Assign', assignmentLabel);
    first.querySelector('select').value = '21';
    actionButton('Assign').click();
    await settle();
    assert.equal(document.querySelectorAll('.inline-form').length, 1, 'A second Assign cannot create another panel.');
    assert.equal(ui.get('.inline-form'), first, 'The existing assignment remains the sole panel.');
    assert.equal(ui.get('.action-bar').hidden, true, 'Toolbar actions remain hidden until the active draft is canceled.');
    assert.equal(first.querySelector('select').value, '21', 'The original assignment choice remains intact.');
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.confirms.length, 0);

    actionButton('Cancel', first).click();
    assert.equal(first.isConnected, false, 'Explicit Cancel removes the active assignment.');
    assert.equal(ui.get('.action-bar').hidden, false, 'Cancel restores the action toolbar.');
    assert.equal(document.activeElement, opener, 'Cancel returns focus to Assign.');
    assert.equal(protectedUnload(ui), false);

    const reopened = await openInlineDraft(ui, 'Assign', assignmentLabel);
    assert.equal(reopened.querySelector('select').value, '20');
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    submitForm(ui, reopened);
    await until(() => !reopened.isConnected, 'deliberately reopened assignment completes');
    assert.equal(requestMutations(ui).length, 1);
    assert.ok(requestMutations(ui)[0].url.endsWith('/assign'));
    assert.deepEqual(JSON.parse(requestMutations(ui)[0].init.body), { version: 'v1', assigneeId: '21' });
  }));

test('dirty pickup blocks Claim, Place hold and Additional Copy preview', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Pickup', pickupLabel);
    ui.edit(`select[aria-label="${pickupLabel}"]`, '102');
    ui.allowDiscard();
    for (const action of ['Claim', 'Place hold', 'Additional copy']) {
      actionButton(action).click(); await settle();
      assert.equal(ui.get('.action-choice'), null, 'the active pickup panel keeps competing reviews closed');
    }
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.confirms.length, 0);
    assert.equal(form.querySelector('select').value, '102');
    assert.equal(ui.get('#additional-copy-create-dialog').open, false);
  }, { status: 'pending_hold', request: { capabilities: { canChangeWorkflowState: true, canPlaceHold: true } } }));

test('dirty pickup submits its own branch choice with the observed preference and version', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Pickup', pickupLabel);
    ui.edit(`select[aria-label="${pickupLabel}"]`, '102');
    submitForm(ui, form);
    await until(() => !form.isConnected, 'pickup authoritative result');
    assert.deepEqual(JSON.parse(requestMutations(ui)[0].init.body), { version: 'v1', preferredPickupBranchId: 102,
      currentPreferredPickupBranchIdAtLoad: 101, currentPreferredPickupBranchObservedAtLoad: true });
    assert.equal(protectedUnload(ui), false);
  }, { status: 'pending_hold' }));

test('Cancel pickup discards only pickup and returns focus without another confirmation', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const opener = actionButton('Pickup');
    const form = await openInlineDraft(ui, 'Pickup', pickupLabel);
    ui.edit(`select[aria-label="${pickupLabel}"]`, '102');
    ui.edit('.edit-form input', 'Retained title');
    actionButton('Cancel', form).click();
    assert.equal(form.isConnected, false);
    assert.equal(document.activeElement, opener);
    assert.equal(ui.confirms.length, 0);
    assert.equal(ui.get('.edit-form input').value, 'Retained title');
    assert.equal(protectedUnload(ui), true);
    submitForm(ui, ui.get('.edit-form'));
    await until(() => requestMutations(ui).length === 1, 'editor Save after explicit pickup Cancel');
  }, { status: 'pending_hold' }));

for (const action of ['Purchase', 'Reject']) {
  test(`dirty rejection choice retains one panel and blocks hidden toolbar actions without mutation (${action})`, () =>
    fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
      const toolbar = ui.get('.action-bar');
      const form = await openInlineDraft(ui, 'Reject', 'Rejection template');
      await until(() => form.querySelector('select').options.length === 3, 'rejection templates loaded');
      ui.edit('.action-choice select', '2'); ui.allowDiscard();
      assert.equal(toolbar.hidden, true, 'The action toolbar is hidden while the rejection panel is active.');
      const mutations = requestMutations(ui).length;
      const confirmations = ui.confirms.length;
      for (const competing of [action, 'Claim', 'Close silently']) {
        actionButton(competing).click(); await settle();
        assert.equal(ui.get('.action-choice'), form);
        assert.equal(form.isConnected, true);
        assert.equal(form.querySelector('select').value, '2');
        assert.equal(toolbar.hidden, true);
        assert.equal(requestMutations(ui).length, mutations, `${competing} cannot mutate through the hidden toolbar.`);
        assert.equal(ui.confirms.length, confirmations, `${competing} cannot create a confirmation through the hidden toolbar.`);
      }
    }));
}

test('dirty rejection choice submits its selected template and clears only after confirmed success', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Reject', 'Rejection template');
    await until(() => form.querySelector('select').options.length === 3, 'rejection templates loaded');
    ui.edit('.action-choice select', '2');
    assert.equal(form.querySelector('button[type="submit"]').textContent, 'Reject and close');
    submitForm(ui, form);
    await until(() => !form.isConnected, 'rejection authoritative result');
    assert.deepEqual(JSON.parse(requestMutations(ui)[0].init.body), { version: 'v1', action: 'reject', rejectionTemplateId: '2' });
    assert.equal(ui.confirms.length, 0, 'the rejection review submits without another decision');
    assert.equal(protectedUnload(ui), false);
  }));

test('returning a rejection choice to baseline still requires explicit Cancel before another action-choice', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    const opener = actionButton('Reject');
    const form = await openInlineDraft(ui, 'Reject', 'Rejection template');
    await until(() => form.querySelector('select').options.length === 3, 'rejection templates loaded');
    ui.edit('.action-choice select', '2'); ui.edit('.action-choice select', '1');
    assert.equal(protectedUnload(ui), false);
    actionButton('Purchase').click();
    assert.equal(ui.get('.action-choice'), form, 'Returning to baseline does not replace the active inline panel.');
    assert.equal(form.isConnected, true);
    assert.equal(ui.get('.action-bar').hidden, true);
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.confirms.length, 0);

    actionButton('Cancel', form).click();
    assert.equal(form.isConnected, false);
    assert.equal(ui.get('.action-bar').hidden, false, 'Cancel restores the action toolbar.');
    assert.equal(document.activeElement, opener, 'Cancel returns focus to Reject.');
    assert.equal(protectedUnload(ui), false);
    actionButton('Purchase').click();
    await until(() => ui.get('.action-choice')?.getAttribute('aria-label') === 'purchase options', 'Purchase opens after explicit Cancel');
    assert.equal(ui.get('.action-choice').getAttribute('aria-label'), 'purchase options');
    assert.equal(ui.confirms.length, 0);
    assert.equal(requestMutations(ui).length, 0);
  }));

test('dirty purchase reminder choice blocks competing actions and submits its own decision', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    actionButton('Purchase').click();
    const form = ui.get('.action-choice');
    form.querySelector('input').checked = true;
    for (const action of ['Reject', 'Claim']) {
      actionButton(action).click(); await settle();
      assert.equal(ui.get('.action-choice'), form);
      assert.equal(form.querySelector('input').checked, true);
    }
    assert.equal(requestMutations(ui).length, 0);
    ui.allowDiscard(); submitForm(ui, form);
    await until(() => !form.isConnected, 'purchase authoritative result');
    assert.deepEqual(JSON.parse(requestMutations(ui)[0].init.body), { version: 'v1', action: 'purchase', emailPurchaseReminder: true });
    assert.equal(protectedUnload(ui), false);
  }, { request: { bibid: null } }));

const resolutionOperation = { id: '71', version: 'op-v1', state: 'outcome_unknown', phase: 'create_started',
  attemptNumber: 2, executionEpoch: 3, patronBarcodeSnapshotMasked: '***0001', bibIdSnapshot: 9001,
  canReconcile: true, canResolveNotPerformed: true };
function fillResolution(ui) {
  const form = ui.get('.resolution-form');
  for (const label of form.querySelectorAll('label')) {
    const control = label.querySelector('input, textarea');
    if (!control || control.disabled) continue;
    if (control.type === 'checkbox') control.checked = true;
    else control.value = `Evidence for ${label.querySelector('span').textContent}`;
    control.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
  }
  return form;
}

test('dirty hold-resolution evidence blocks Claim and reconciliation without losing attestations', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = fillResolution(ui);
    const values = [...form.querySelectorAll('input, textarea')].map(control => [control.value, control.checked]);
    ui.allowDiscard(); actionButton('Claim').click();
    actionButton('Reconcile provider state', ui.get('.hold-operation')).click(); await settle();
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.confirms.length, 0);
    assert.deepEqual([...form.querySelectorAll('input, textarea')].map(control => [control.value, control.checked]), values);
    assert.match(ui.get('#app-status').textContent, blockedDraftMessage);
  }, { status: 'pending_hold', holdOperation: resolutionOperation }));

test('dirty hold-resolution submits its own evidence and refreshes the authoritative request', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = fillResolution(ui);
    let resolved = false;
    ui.setApi(({ pathname, init, request }) => {
      if (pathname.endsWith('/hold-operations/71/resolve') && init.method === 'POST') {
        resolved = true;
        return response(200, { committed: true, code: 'resolved', operationId: '71', finalStatus: 'pending_hold' });
      }
      if (resolved && pathname.endsWith(`/title-requests/${id}`)) return response(200,
        { ...request, version: 'v2', holdOperation: null });
    });
    ui.allowDiscard(); submitForm(ui, form);
    await until(() => !form.isConnected, 'resolution authoritative refresh');
    assert.equal(requestMutations(ui).length, 1);
    const body = JSON.parse(requestMutations(ui)[0].init.body);
    assert.equal(body.version, 'op-v1');
    assert.equal(body.requestVersion, 'v1');
    assert.equal(body.outcome, 'not_performed');
    assert.equal(body.reason, 'Evidence for Reason');
    assert.equal(body.evidenceReference, 'Evidence for Evidence reference');
    assert.equal(body.proofSource, 'Evidence for Evidence provenance');
    assert.equal(body.causalConnection, 'Evidence for Connection to this exact attempt');
    assert.equal(body.operationSpecificProofAttested, true);
    assert.equal(body.originalExecutorExcluded, true);
    assert.equal(body.executorExclusionAttested, true);
    assert.equal(protectedUnload(ui), false);
    assert.match(ui.get('#app-status').textContent, /resolved as confirmed|resolved as not performed/);
  }, { status: 'pending_hold', holdOperation: resolutionOperation }));

test('hold-resolution Revert restores its baseline without discarding a competing assignment', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = fillResolution(ui);
    const assignment = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    ui.allowDiscard(); submitForm(ui, form); await settle();
    assert.equal(requestMutations(ui).length, 0, 'resolution cannot consume assignment');
    assert.match(ui.get('#app-status').textContent, blockedDraftMessage);
    actionButton('Revert resolution changes', form).click();
    assert.ok([...form.querySelectorAll('input, textarea')].every(control => control.type === 'checkbox' ? !control.checked : !control.value));
    assert.equal(document.activeElement, form.querySelector('select'));
    assert.equal(assignment.querySelector('select').value, '21');
    assert.equal(ui.confirms.length, 0);
    actionButton('Cancel', assignment).click();
    assert.equal(protectedUnload(ui), false);
    actionButton('Claim').click();
    approveTitleClaim(ui);
    await until(() => requestMutations(ui).length === 1, 'clean recovery permits Claim');
  }, { status: 'pending_hold', holdOperation: resolutionOperation }));

for (const action of ['Claim', 'Unclaim', 'Clear claim', 'Close task']) {
  test(`dirty Additional Copy assignment blocks ${action}`, () =>
    fixture('?stage=additional_copies&scope=2&request=71', async ui => {
      const form = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
      ui.edit(`select[aria-label="${copyAssignmentLabel}"]`, '21'); ui.allowDiscard();
      actionButton(action).click(); await settle();
      assert.equal(requestMutations(ui).length, 0);
      assert.equal(form.querySelector('select').value, '21');
      assert.equal(ui.confirms.length, 0);
      assert.match(ui.get('#app-status').textContent, blockedDraftMessage);
    }, { copyRequest: { claimedByStaffUserId: action === 'Unclaim' ? '20' : action === 'Clear claim' ? '22' : null,
      capabilities: { canClaim: true, canUnclaim: true, canClearClaim: true, canAssign: true, canClose: true } } }));
}

test('Additional Copy reuses one assignment owner and retires Cancel and submit handlers before reopening', () =>
  fixture('?stage=additional_copies&scope=2&request=71', async ui => {
    const opener = actionButton('Assign');
    const form = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
    const select = form.querySelector('select'), cancel = actionButton('Cancel', form);
    const candidateReads = () => ui.calls.filter(call => call.url.includes('/assignment-candidates')).length;
    const reads = candidateReads();
    ui.edit(`select[aria-label="${copyAssignmentLabel}"]`, '21');
    opener.focus(); opener.click(); await settle();
    assert.equal(ui.get(`select[aria-label="${copyAssignmentLabel}"]`), select);
    assert.equal(select.closest('form'), form);
    assert.equal(ui.get('#request-dialog-body').querySelectorAll('.inline-form').length, 1);
    assert.equal(candidateReads(), reads, 'mounted activation does not fetch or register another draft');
    assert.equal(select.value, '21');
    assert.equal(document.activeElement, select);
    assert.equal(protectedUnload(ui), true);
    actionButton('Claim').click(); await settle();
    assert.equal(requestMutations(ui).length, 0, 'the original dirty baseline still protects competing actions');
    cancel.click();
    assert.equal(document.activeElement, opener);
    assert.equal(protectedUnload(ui), false);
    const replacement = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
    assert.notEqual(replacement, form); assert.equal(candidateReads(), reads + 1);
    ui.edit(`select[aria-label="${copyAssignmentLabel}"]`, '21');
    // Even a reattached retired form has no authority over the live editor.
    ui.get('#request-dialog-body').append(form);
    replacement.querySelector('select').focus();
    cancel.click(); submitForm(ui, form); await settle();
    assert.equal(replacement.isConnected, true);
    assert.equal(document.activeElement, replacement.querySelector('select'));
    assert.equal(protectedUnload(ui), true);
    assert.equal(requestMutations(ui).length, 0);
    form.remove();
    actionButton('Cancel', replacement).click();
    assert.equal(protectedUnload(ui), false, 'only the current draft remains registered');
  }, { copyRequest: {} }));

test('dirty Additional Copy assignment submits its own draft and protects its fields while pending', () =>
  fixture('?stage=additional_copies&scope=2&request=71', async ui => {
    const form = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
    ui.edit(`select[aria-label="${copyAssignmentLabel}"]`, '21');
    let resolve;
    ui.setOperation(() => new Promise(done => { resolve = done; }));
    submitForm(ui, form); await until(() => resolve, 'copy assignment dispatched');
    assert.equal(form.querySelector('select').disabled, true);
    actionButton('Claim').click(); ui.get('[data-view="profile"]').click();
    assert.equal(requestMutations(ui).length, 1);
    assert.equal(ui.get('#request-dialog').open, true);
    assert.deepEqual(JSON.parse(requestMutations(ui)[0].init.body), { version: 'copy-v1', assigneeId: '21' });
    resolve(response(200, { committed: true, request: { ...ui.readCopyRequest(), version: 'copy-v2' }, finalStatus: 'open' }));
    await until(() => !form.isConnected, 'copy assignment authoritative render');
    assert.equal(protectedUnload(ui), false);
    ui.setOperation(null);
    const reopened = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
    assert.equal(reopened.querySelector('select').value, '20');
    assert.equal(protectedUnload(ui), false);
  }, { copyRequest: {} }));

test('clean Additional Copy assignment permits Claim; Cancel clears only a dirty assignment', () =>
  fixture('?stage=additional_copies&scope=2&request=71', async ui => {
    const form = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
    assert.equal(protectedUnload(ui), false);
    actionButton('Claim').click(); await until(() => !form.isConnected, 'clean form does not block Claim');
    const opener = actionButton('Assign');
    const next = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
    ui.edit(`select[aria-label="${copyAssignmentLabel}"]`, '21');
    actionButton('Cancel', next).click();
    assert.equal(document.activeElement, opener);
    assert.equal(protectedUnload(ui), false);
    actionButton('Close task').click(); await settle();
    assert.equal(ui.confirms.length, 1, 'the task close keeps its existing confirmation');
  }, { copyRequest: {} }));

for (const exit of ['back', 'forward', 'close', 'sign-out']) {
  test(`Additional Copy assignment protects ${exit} and beforeunload`, () =>
    fixture('?stage=additional_copies&scope=2&request=71', async ui => {
      if (exit === 'forward') {
        ui.dom.window.history.pushState({ marker: 'next' }, '', '?stage=profile');
        await ui.back();
      }
      if (exit === 'back') ui.dom.window.history.pushState({ marker: 'detail' }, '', ui.dom.window.location.href);
      const form = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
      ui.edit(`select[aria-label="${copyAssignmentLabel}"]`, '21');
      const url = ui.dom.window.location.href;
      if (exit === 'back') await ui.back();
      if (exit === 'forward') await ui.forward();
      if (exit === 'close') ui.get('#close-request').click();
      if (exit === 'sign-out') ui.get('#sign-out').click();
      await settle();
      assert.equal(ui.dom.window.location.href, url);
      assert.equal(form.isConnected, true);
      assert.equal(form.querySelector('select').value, '21');
      assert.equal(protectedUnload(ui), true);
      assert.equal(requestMutations(ui).length, 0);
      assert.equal(ui.confirms.length, 1);
      ui.allowDiscard(); ui.get('[data-view="profile"]').click(); await settle();
      assert.equal(form.isConnected, false);
      submitForm(ui, form); await settle();
      assert.equal(requestMutations(ui).length, 0);
      assert.equal(protectedUnload(ui), false);
    }, { copyRequest: {} }));
}

test('Additional Copy preview rechecks inline drafts after its asynchronous load', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Assign', assignmentLabel);
    let resolvePreview;
    ui.setApi(({ pathname, init }) => pathname.endsWith('/additional-copy') && init.method === 'GET'
      ? new Promise(done => { resolvePreview = done; }) : undefined);
    actionButton('Additional copy').click(); await until(() => resolvePreview, 'preview load pending');
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    resolvePreview(response(200, { version: 'v1', bibid: 9001, openCount: 0 })); await settle();
    assert.equal(ui.get('#additional-copy-create-dialog').open, false);
    assert.equal(form.querySelector('select').value, '21');
    assert.match(ui.get('#app-status').textContent, blockedDraftMessage);
    assert.equal(requestMutations(ui).length, 0);
  }, { status: 'pending_hold' }));

test('Additional Copy creation rechecks competing parent drafts before recording an attempt', () =>
  fixture(`?stage=pending_hold&scope=2&request=${id}`, async ui => {
    const form = await openInlineDraft(ui, 'Assign', assignmentLabel);
    await openCopyPreview(ui);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    submitCopy(ui); await settle();
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), null);
    assert.equal(form.querySelector('select').value, '21');
    assert.equal(ui.get('#additional-copy-create-dialog').open, true);
    assert.match(ui.get('#app-status').textContent, blockedDraftMessage);
  }, { status: 'pending_hold', staff: actorA }));

for (const kind of ['assignment', 'pickup', 'rejection', 'copy-assignment']) {
  test(`stale ${kind} load cannot register against an authoritative replacement version`, () =>
    fixture(kind === 'copy-assignment' ? '?stage=additional_copies&scope=2&request=71'
      : `?stage=${kind === 'pickup' ? 'pending_hold' : 'suggestion'}&scope=2&request=${id}`, async ui => {
      let resolveLoad;
      ui.setApi(({ pathname }) => pathname.endsWith(kind === 'pickup' ? '/pickup-options'
        : kind === 'rejection' ? '/rejection-templates' : '/assignment-candidates')
        ? new Promise(done => { resolveLoad = done; }) : undefined);
      actionButton(kind === 'pickup' ? 'Pickup' : kind === 'rejection' ? 'Reject' : 'Assign').click();
      await until(() => resolveLoad, 'inline load pending');
      const titleReads = ui.calls.filter(call => call.url.includes(`/title-requests/${id}?`)).length;
      if (kind === 'rejection') {
        ui.get('.action-choice button:last-child').click();
        await settle();
      }
      actionButton('Claim').click();
      if (kind !== 'copy-assignment') approveTitleClaim(ui);
      await until(() => /claimed/i.test(ui.get('#app-status').textContent), 'authoritative Claim rendered');
      resolveLoad(response(200, kind === 'pickup' ? { version: 'v1', selectedPickupBranchId: 101,
        pickupBranches: [{ id: 101, label: 'Main' }, { id: 102, label: 'Branch' }] }
        : kind === 'rejection' ? { items: [{ id: '1', name: 'Default' }], defaultTemplateId: '1' }
          : { candidates: [{ id: '20', displayName: 'Staff A' }, { id: '21', displayName: 'Staff B' }] }));
      await settle();
      assert.equal(ui.get('.inline-form'), null);
      assert.equal(ui.get('.action-choice'), null);
      assert.equal(protectedUnload(ui), false);
      assert.equal(requestMutations(ui).length, 1);
      if (kind !== 'copy-assignment') assert.equal(ui.calls.filter(call => call.url.includes(`/title-requests/${id}?`)).length, titleReads);
    }, { status: kind === 'pickup' ? 'pending_hold' : 'suggestion', copyRequest: kind === 'copy-assignment' ? {} : undefined }));
}

for (const detailResponse of ['embedded', 'delayed', 'failed']) {
  test(`confirmed Claim withdraws Suggestions count before ${detailResponse} detail and queue review`, () =>
    fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
      const updated = { ...ui.readRequest(), version: 'v2', claimedByStaffUserId: '20' };
      const filter = ui.get('#claim-filter');
      filter.value = 'unclaimed'; filter.dispatchEvent(new ui.dom.window.Event('change'));
      await until(() => ui.get('#requests-count').textContent === ' (1)', 'initial unclaimed queue read accepted');
      let detail, queue;
      ui.setOperation(() => response(200, { committed: true, finalStatus: 'suggestion',
        request: detailResponse === 'embedded' ? updated : null, refreshUnavailable: detailResponse !== 'embedded' }));
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith(`/title-requests/${id}`)) return new Promise(resolve => { detail = resolve; });
        if (pathname.endsWith('/title-requests/queue')) return new Promise(resolve => { queue = resolve; });
      });
      actionButton('Claim').click(); approveTitleClaim(ui);
      if (detailResponse !== 'embedded') {
        await until(() => detail, 'confirmed Claim awaits its detail');
        assert.equal(ui.get('#requests-count').textContent, '');
        assert.match(ui.get('#requests-count-state').textContent, /unavailable/);
        detail(detailResponse === 'failed' ? response(503, {}) : response(200, updated));
      }
      await until(() => queue, 'authoritative queue refresh started');
      assert.equal(ui.get('#requests-count').textContent, '');
      assert.match(ui.get('#requests-count-state').textContent, /loading/);
      queue(response(200, { scope: '2', items: [updated], organizations: defaultOrganizations }));
      await until(() => ui.get('#requests-count').textContent === ' (0)', 'confirmed zero from refreshed claims');
    }));
}

test('Recent Requests honors the dirty Profile discard boundary', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    await ui.open(); await ui.closeDetail();
    ui.get('[data-view="profile"]').click(); await settle();
    ui.edit('#weekly-email', 'draft@example.org');
    const currentUrl = ui.dom.window.location.href;
    ui.get('#recent-request-list button').click(); await settle();
    assert.equal(ui.dom.window.location.href, currentUrl);
    assert.equal(ui.get('#request-dialog').open, false);
    assert.equal(ui.get('#weekly-email').value, 'draft@example.org');
    ui.allowDiscard(); ui.get('#recent-request-list button').click();
    await until(() => ui.get('#request-dialog').open, 'confirmed Profile discard opens recent request');
    assert.equal(ui.get('#weekly-email').value, 'weekly@example.org');
    assert.equal(ui.params().get('request'), id);
  }, { staff: { ...actorA, ...profileStaff, authenticationEmail: 'staff@example.org' } }));

for (const retirement of ['sign-out', 'role change']) {
  test(`Recent Requests drops a delayed title after ${retirement}`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      await ui.open(); await ui.closeDetail();
      let complete, signal;
      ui.setApi(({ pathname, init }) => {
        if (!pathname.endsWith('/title-requests/recent')) return;
        signal = init.signal;
        return new Promise(resolve => { complete = resolve; });
      });
      ui.get('#recent-work').open = true;
      await until(() => complete, 'authorized summary is pending');
      if (retirement === 'sign-out') ui.get('#sign-out').click();
      else {
        ui.setStaff({ role: 'staff', organizationId: 2 });
        ui.get('#refresh-queue').click();
      }
      await until(() => ui.get('#workspace').hidden, 'the previous session is retired');
      assert.equal(signal.aborted, true);
      complete(response(200, [{ id, title: 'Retired title' }]));
      await settle();
      assert.equal(ui.get('#recent-request-list').textContent, '');
    }, { staff: actorA }));
}

test('bulk access loss from a concurrent read retains the pending ledger until DELETE confirms, without attempting later items', () =>
  fixture('?stage=profile', async ui => {
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'Requests navigation accepted');
    ui.get('[data-status="closed"]').click();
    await until(() => !ui.get('#bulk-delete-closed').hidden, 'Closed work selected');
    await previewBulk(ui);
    let resolveDelete;
    ui.setApi(({ pathname, init }) => {
      if (init.method === 'DELETE') return new Promise(done => { resolveDelete = done; });
      if (pathname.endsWith('/title-requests/queue')) return response(401, { code: 'staff_session_invalid' });
    });
    ui.get('#bulk-delete-execute').click(); await until(() => resolveDelete, 'destructive request pending');
    const currentUrl = ui.dom.window.location.href;
    ui.get('#refresh-queue').click(); await until(() => ui.get('#workspace').hidden, 'concurrent read lost access');
    assert.match(ui.get('#signed-out-message').textContent, /outcome unconfirmed/);
    assert.match(ui.get('#signed-out-message').textContent, /not attempted/);
    assert.equal(protectedUnload(ui), true);
    await ui.back(); assert.equal(ui.dom.window.location.href, currentUrl);
    resolveDelete(response(200, { deleted: true }));
    await until(() => /Confirmed deleted: 1 of 2/.test(ui.get('#signed-out-message').textContent), 'late DELETE result retained');
    assert.match(ui.get('#signed-out-message').textContent, /Attempted: 1/);
    assert.match(ui.get('#signed-out-message').textContent, /not attempted/);
    assert.equal(ui.calls.filter(call => call.init.method === 'DELETE').length, 1);
    assert.equal(protectedUnload(ui), false);
  }, { status: 'closed', copyItems: [{ id: '71', type: 'additional_copy', status: 'closed', version: 'copy-v1',
    libraryOrgId: 2, libraryOrgName: 'Library A', title: 'Not attempted copy' }] }));

test('route validation retains its source and rechecks a draft created while target scope loads', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    await ui.open();
    const accepted = ui.dom.window.location.href;
    let validateScope;
    ui.setApi(({ pathname }) => pathname.endsWith('/organizations')
      ? new Promise(done => { validateScope = done; }) : undefined);
    ui.dom.window.history.back();
    await until(() => validateScope, 'target validation pending');
    assert.equal(ui.get('#request-dialog').open, true, 'source is mounted until validation and final admission');
    ui.edit('.edit-form input', 'New draft during target validation');
    validateScope(response(200, { code: 'ok', data: defaultOrganizations }));
    await until(() => ui.dom.window.location.href === accepted, 'rejected target restores accepted history entry');
    assert.equal(ui.get('#request-dialog').open, true);
    assert.equal(ui.get('.edit-form input').value, 'New draft during target validation');
    assert.equal(ui.confirms.length, 1);
    assert.equal(requestMutations(ui).length, 0);
  }));

for (const owner of ['request editor', 'Staff Suggestion']) {
  test(`programmatic Polaris changes to an already-dirty ${owner} require fresh navigation consent`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      const isRequest = owner === 'request editor';
      if (isRequest) await ui.open();
      else {
        const scope = ui.get('#library-scope');
        scope.value = '3'; scope.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
        await until(() => ui.params().get('scope') === '3', 'source library selected');
        ui.get('#new-suggestion').click(); await settle();
        const servicing = ui.get('[aria-label="Servicing library"]');
        servicing.value = '3'; servicing.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
        ui.edit('[aria-label="Patron barcode or name"]', '20000000000001');
        ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
        await until(() => ui.get('.staff-suggestion-fields'), 'suggestion form ready');
      }
      const titleSelector = isRequest ? '.edit-form input' : '.staff-suggestion-fields input[maxlength="500"]';
      ui.edit(titleSelector, 'Already dirty');
      const accepted = ui.dom.window.location.href;
      let validateScope;
      const selected = { bibId: 9002, title: 'New Polaris title', author: 'New author', identifier: '9780000000002' };
      ui.setApi(({ pathname, init }) => {
        if (pathname.endsWith('/organizations')) return new Promise(done => { validateScope = done; });
        if (pathname.endsWith('/bib-lookup')) return response(200,
          JSON.parse(init.body).mode === 'bib' ? selected : { ...JSON.parse(init.body), results: [selected], totalMatches: 1, hasPreviousPage: false, hasNextPage: false });
      });
      require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, message => { ui.confirms.push(message); return ui.confirms.length === 1; });
      ui.dom.window.history.back();
      await until(() => validateScope, 'route validation pending after first consent');
      assert.equal(ui.confirms.length, 1);
      const form = ui.get(isRequest ? '.edit-form' : '.staff-suggestion-fields');
      [...form.querySelectorAll('button')].find(button => button.textContent.trim() === 'Search Polaris catalog').click();
      ui.get('#polaris-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
      await until(() => ui.get('#polaris-results button'), 'real Polaris search result');
      ui.get('#polaris-results button').click();
      await until(() => !ui.get('#polaris-dialog').open, 'programmatic Polaris selection applied');
      const newerTitle = ui.get(titleSelector).value;
      assert.match(newerTitle, /New Polaris title/);
      validateScope(response(200, { code: 'ok', data: defaultOrganizations }));
      await until(() => ui.dom.window.location.href === accepted, 'declined fresh consent restores source history');
      assert.equal(ui.confirms.length, 2, 'first consent cannot authorize discarding newer programmatic values');
      assert.equal(ui.get(isRequest ? '#request-dialog' : '#staff-suggestion-dialog').open, true);
      assert.equal(ui.get(titleSelector).value, newerTitle);
      assert.equal(protectedUnload(ui), true);
      assert.ok(!ui.calls.some(call => /\/(action|assign|sign-out)$/.test(call.url)));
      assert.ok(!ui.calls.some(call => call.url.endsWith('/suggestions')));
    }));
}

test('Analytics view round trip preserves scope/range and rejects the prior activation response', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    const pending = [];
    const analyticsData = (scope, range, label) => ({
      scope: { mode: scope === 'all' ? 'all' : 'library', libraryOrgId: scope === 'all' ? null : Number(scope), label, superAdmin: true },
      dateRange: {
        key: range, start: '2026-09-01T04:00:00Z', end: '2026-10-01T03:59:59Z',
        startDate: '2026-09-01', endDate: '2026-09-30', timeZoneId: 'America/New_York'
      },
      availableLibraries: [{ orgId: 2, name: 'Library A' }], summary: {}, stageCounts: {},
      aging: {}, exceptions: {}, closedReasons: []
    });
    ui.setApi(({ pathname, parsed, init }) => pathname.endsWith('/analytics')
      ? new Promise(resolve => pending.push({ parsed, init, resolve })) : undefined);
    ui.get('[data-view="analytics"]').click();
    await until(() => pending.length === 1, 'initial Analytics request');
    pending[0].resolve(response(200, analyticsData('all', 'lastMonth', 'All libraries')));
    await until(() => ui.get('#analytics-container').textContent.includes('All libraries:'), 'initial Analytics report');
    ui.get('#analytics-scope').value = '2';
    ui.get('#analytics-scope').dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => pending.length === 2, 'library-scoped request');
    pending[1].resolve(response(200, analyticsData('2', 'lastMonth', 'Library A')));
    await until(() => ui.get('#analytics-container').textContent.includes('Library A:'), 'scoped Analytics report');
    ui.get('#analytics-date-range').value = 'last90';
    ui.get('#analytics-date-range').dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => pending.length === 3, 'selected range request');
    ui.get('[data-view="profile"]').click(); await settle();
    assert.equal(pending[2].init.signal.aborted, true, 'leaving aborts visible reads');
    ui.get('[data-view="analytics"]').click();
    await until(() => pending.length === 4, 'first reactivated request');
    assert.equal(pending[3].parsed.searchParams.get('scope'), '2');
    assert.equal(pending[3].parsed.searchParams.get('range'), 'last90');
    pending[3].resolve(response(200, analyticsData('2', 'last90', 'Current activation')));
    await until(() => ui.get('#analytics-container').textContent.includes('Current activation'), 'reactivated report');
    assert.equal(ui.get('#analytics-scope').value, '2');
    assert.equal(ui.get('#analytics-date-range').value, 'last90');
    const focused = document.activeElement;
    pending[2].resolve(response(200, analyticsData('all', 'lastMonth', 'Stale activation')));
    await settle();
    assert.match(ui.get('#analytics-container').textContent, /Current activation/);
    assert.doesNotMatch(ui.get('#analytics-container').textContent, /Stale activation/);
    assert.equal(document.activeElement, focused);

    ui.get('#analytics-date-range').value = 'custom';
    ui.get('#analytics-date-range').dispatchEvent(new ui.dom.window.Event('change'));
    ui.edit('#analytics-start-date', '2026-11-01');
    ui.edit('#analytics-end-date', '2026-11-02');
    const beforeAnalyticsExit = pending.length;
    ui.get('[data-view="profile"]').click(); await settle();
    assert.equal(pending.length, beforeAnalyticsExit, 'drafting custom dates does not fetch on view exit');
    ui.get('[data-view="analytics"]').click();
    await until(() => pending.length === beforeAnalyticsExit + 1, 'report refresh after returning to Analytics');
    assert.equal(pending.at(-1).parsed.searchParams.get('range'), 'last90');
    pending.at(-1).resolve(response(200, analyticsData('2', 'last90', 'Custom draft restored')));
    await until(() => ui.get('#analytics-container').textContent.includes('Custom draft restored'), 'restored Analytics report');
    assert.equal(ui.get('#analytics-date-range').value, 'custom');
    assert.equal(ui.get('#analytics-start-date').value, '2026-11-01');
    assert.equal(ui.get('#analytics-end-date').value, '2026-11-02');
  }));

test('Analytics custom drafts leave without a prompt and Settings drafts keep their existing navigation guard', () =>
  fixture('?stage=settings#settings-patron', async ui => {
    await until(() => !ui.get('#settings-form').hidden, 'Settings editor loaded');
    ui.edit('#patron-login-note', 'Unsaved Settings note');
    ui.setApi(({ pathname }) => pathname.endsWith('/analytics') ? response(200, {
      scope: { mode: 'all', libraryOrgId: null, label: 'All libraries', superAdmin: true },
      dateRange: { key: 'lastMonth', start: '2026-10-01T04:00:00Z', end: '2026-11-01T03:59:59Z',
        startDate: '2026-10-01', endDate: '2026-10-31', timeZoneId: 'America/New_York' },
      availableLibraries: [], summary: {}, stageCounts: {}, closedReasons: [],
      aging: { thresholdDays: 30, openOlderThanThreshold: 0, averageAgeByStage: [] },
      exceptions: { holdFailures: 0, identifierFailures: 0 }
    }) : undefined);

    ui.get('[data-view="analytics"]').click(); await settle();
    assert.equal(ui.params().get('stage'), 'settings');
    assert.equal(ui.get('#patron-login-note').value, 'Unsaved Settings note');
    assert.equal(ui.confirms.length, 1, 'Settings navigation still asks before discarding a draft');
    ui.allowDiscard();
    ui.get('[data-view="analytics"]').click();
    await until(() => ui.params().get('stage') === 'analytics' &&
      ui.get('#analytics-container').textContent.includes('All libraries:'), 'Analytics entered after Settings discard');
    ui.get('#analytics-date-range').value = 'custom';
    ui.get('#analytics-date-range').dispatchEvent(new ui.dom.window.Event('change'));
    ui.edit('#analytics-start-date', '2026-11-01');
    ui.edit('#analytics-end-date', '2026-11-02');
    const confirmsBeforeExit = ui.confirms.length;
    ui.get('[data-view="profile"]').click(); await settle();
    assert.equal(ui.confirms.length, confirmsBeforeExit, 'Analytics date drafts do not add navigation prompts');
    ui.get('[data-view="analytics"]').click();
    await until(() => ui.params().get('stage') === 'analytics', 'returned to Analytics');
    assert.equal(ui.get('#analytics-date-range').value, 'custom');
    assert.equal(ui.get('#analytics-start-date').value, '2026-11-01');
    assert.equal(ui.get('#analytics-end-date').value, '2026-11-02');
  }));

test('programmatic hold-resolution Revert invalidates consent while a competing editor draft remains', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    await ui.open();
    ui.edit('.edit-form input', 'Competing editor draft');
    ui.edit('.resolution-form textarea[required]', 'Unsaved resolution reason');
    const accepted = ui.dom.window.location.href;
    let validateScope;
    ui.setApi(({ pathname }) => pathname.endsWith('/organizations')
      ? new Promise(resolve => { validateScope = resolve; }) : undefined);
    require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, message => { ui.confirms.push(message); return ui.confirms.length === 1; });
    ui.dom.window.history.back();
    await until(() => validateScope, 'route validation after initial request consent');
    [...ui.get('.resolution-form').querySelectorAll('button')].find(button => button.textContent === 'Revert resolution changes').click();
    assert.equal(ui.get('.resolution-form textarea[required]').value, '');
    validateScope(response(200, { code: 'ok', data: defaultOrganizations }));
    await until(() => ui.dom.window.location.href === accepted, 'fresh consent rejects discarding competing editor');
    assert.equal(ui.confirms.length, 2);
    assert.equal(ui.get('.edit-form input').value, 'Competing editor draft');
    assert.equal(protectedUnload(ui), true);
  }, { holdOperation: { id: '81', version: 'hold-v1', state: 'unknown', phase: 'acquired',
    attemptNumber: 1, canResolveNotPerformed: true } }));

for (const settingsScope of ['2', 'system', '1']) {
  test(`authoritative ${settingsScope} Settings configuration refresh invalidates cached Title form configuration`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      let configurationReads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname === '/api/asap/config') {
          configurationReads++;
          return response(200, { availableFormats: ['book'], formatLabels: { book: configurationReads === 1 ? 'Configuration A' : 'Configuration B' } });
        }
      });
      await ui.open();
      assert.match(ui.get('[aria-label="Format"]').textContent, /Configuration A/);
      ui.get('#close-request').click();
      ui.dom.window.history.pushState({}, '', `?stage=settings&settingsScope=${settingsScope}`);
      ui.dom.window.dispatchEvent(new ui.dom.window.PopStateEvent('popstate'));
      await until(() => !ui.get('#settings-view').hidden && !ui.get('#settings-form').hidden, 'authoritative configuration refresh');
      ui.get('[data-view="queue"]').click(); await settle();
      await ui.open();
      assert.equal(configurationReads, 2, 'reopen fetches fresh public form configuration');
      assert.match(ui.get('[aria-label="Format"]').textContent, /Configuration B/);
    }));
}

test('staff roster review preserves the cached Title configuration', () =>
  fixture('?stage=settings&settingsScope=2', async ui => {
    let configurationReads = 0, rosterReads = 0, updated = false;
    ui.setApi(({ pathname }) => {
      if (updated && pathname.endsWith('/settings')) return response(200, { ...settingsSnapshot('2'), version: 'externally-updated' });
      if (pathname === '/api/asap/config') {
        configurationReads++;
        return response(200, { availableFormats: ['book'], formatLabels: { book: updated ? 'Updated configuration' : 'Cached configuration' } });
      }
      if (pathname.endsWith('/users')) { rosterReads++; return response(200, { users: [] }); }
      if (pathname.endsWith('/audit')) return response(200, { data: [] });
    });
    ui.get('[data-view="queue"]').click(); await settle(); await ui.open();
    await ui.closeDetail();
    ui.get('[data-view="settings"]').click(); await settle();
    ui.get('[data-settings-panel="staff"]').click();
    await until(() => rosterReads === 1 && !ui.get('#staff-refresh').disabled &&
      !ui.get('#settings-form').inert, 'authoritative roster reviewed');
    assert.equal(ui.get('#staff-access-status').textContent, '');
    ui.get('[data-view="queue"]').click(); await settle();
    await ui.open();
    assert.equal(configurationReads, 1, 'staff access review does not invalidate public form configuration');
    assert.match(ui.get('[aria-label="Format"]').textContent, /Cached configuration/);
    await ui.closeDetail();
    updated = true;
    ui.get('[data-view="settings"]').click();
    await until(() => ui.get('#settings-version').value === 'externally-updated', 'New library version accepted');
    ui.get('[data-view="queue"]').click();
    await until(() => !ui.get('#queue-view').hidden, 'Queue accepted');
    await ui.open();
    assert.equal(configurationReads, 2, 'the changed Settings version invalidates cached Title configuration');
    assert.match(ui.get('[aria-label="Format"]').textContent, /Updated configuration/);
  }));

for (const commit of ['library save', 'system save', 'library reset']) {
  test(`confirmed ${commit} invalidates Title configuration even when Settings refresh fails`, () =>
    fixture(`?stage=settings&settingsScope=${commit === 'system save' ? 'system' : '2'}`, async ui => {
      let committed = false, failRefresh = true, configurationReads = 0, reloads = 0;
      const expectedOrgId = commit === 'system save' ? 'system' : '2';
      ui.setApi(({ pathname, init }) => {
        if (pathname === '/api/asap/config') {
          configurationReads++;
          return response(200, { availableFormats: ['book'], formatLabels: { book: committed ? 'Configuration B' : 'Configuration A' } });
        }
        if ((pathname.endsWith('/settings') || pathname.endsWith('/settings/reset')) && init.method === 'POST') {
          committed = true;
          return pathname.endsWith('/settings/reset')
            ? response(200, { code: 'reset', data: { orgId: expectedOrgId, version: 'settings-v2' } })
            : response(200, { code: 'saved', data: { orgId: expectedOrgId, version: 'settings-v2' } });
        }
        if (pathname.endsWith('/settings') && committed) {
          reloads++;
          if (failRefresh) return response(503, { message: 'Forced post-commit reload failure' });
        }
      });
      await until(() => !ui.get('#settings-form').hidden, 'Settings cached before the Title configuration');
      ui.get('[data-view="queue"]').click(); await settle(); await ui.open();
      assert.match(ui.get('[aria-label="Format"]').textContent, /Configuration A/);
      await ui.closeDetail();
      ui.get('[data-view="settings"]').click(); await settle();
      ui.allowDiscard();
      if (commit === 'library reset') {
        ui.get('#settings-reset-trigger').click();
        ui.get('#settings-reset').click();
      }
      else {
        if (commit === 'library save') {

        }
        ui.edit('#patron-login-note', 'Configuration B note');
        ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
      }
      await until(() => /could not be refreshed/.test(ui.get('#settings-message').textContent), 'confirmed commit and failed presentation refresh');
      assert.equal(committed, true); assert.equal(ui.get('#settings-save-title').textContent, 'Saved; reload needed');
      const staleControlsInert = ui.get('#settings-form').inert;
      const posts = ui.calls.filter(postedCommand).length;
      ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
      await settle(); assert.equal(ui.calls.filter(postedCommand).length, posts);
      ui.get('[data-view="queue"]').click(); await settle(); await ui.open();
      assert.equal(configurationReads, 2, 'confirmed source change forces a configuration fetch despite failed refresh');
      assert.match(ui.get('[aria-label="Format"]').textContent, /Configuration B/);
      assert.equal(staleControlsInert, true, 'stale Settings controls cannot be edited as authoritative');
      await ui.closeDetail();
      const beforeReturn = reloads; failRefresh = false;
      ui.get('[data-view="settings"]').click();
      await until(() => reloads > beforeReturn && !ui.get('#settings-form').inert, 'returning to Settings reviews the confirmed commit');
      assert.equal(ui.get('#settings-save-title').textContent, 'No unsaved changes');
    }));
}

for (const kind of ['Title', 'Additional Copy']) {
  test(`own Staff Access metadata revision reaches shell/Profile and subsequent ${kind} delete`, () =>
    fixture('?stage=settings&settingsScope=2', async ui => {
      let configurationReads = 0, deletes = 0, saved = false;
      ui.setApi(({ pathname, init }) => {
        const current = ui.readStaff();
        if (pathname.endsWith('/users') && init.method === 'GET') return response(200, { users: [{ notificationEmail: null, ...current, active: true, userPrincipalName: current.authenticationEmail }] });
        if (pathname.endsWith('/audit')) return response(200, { data: [] });
        if (pathname.endsWith('/users/20') && init.method === 'PUT') {
          const body = JSON.parse(init.body);
          assert.equal(body.email, current.authenticationEmail); assert.equal(body.version, 'actor-v1');
          ui.setStaff({ displayName: body.displayName, notificationEmail: body.email, version: 'actor-v2' });
          saved = true; return response(200, { user: { ...ui.readStaff(), userPrincipalName: body.email, active: true },
            cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
        }
        if (pathname === '/api/asap/config') { configurationReads++; return response(200, { availableFormats: ['book'], formatLabels: { book: 'Cached configuration' } }); }
        if (init.method === 'DELETE') {
          assert.equal(JSON.parse(init.body).actorVersion, 'actor-v2'); deletes++;
          return response(200, { deleted: true });
        }
      });
      ui.get('[data-view="queue"]').click(); await settle(); ui.get('[data-status="closed"]').click(); await settle(); await ui.open();
      await ui.closeDetail();
      ui.get('[data-view="settings"]').click(); await settle();
      ui.get('[data-settings-panel="staff"]').click();
      await until(() => ui.get('.settings-staff-row'), 'own admin roster row');
      ui.get('.settings-staff-summary').click();
      ui.edit('.settings-staff-row input[aria-label^="Display name"]', 'New authoritative name');
      [...ui.get('.settings-staff-row').querySelectorAll('button')].find(button => button.textContent === 'Save changes').click();
      await until(() => saved && /Staff changes saved/.test(ui.get('#staff-access-status').textContent) && !ui.get('#settings-form').inert, 'metadata committed and authoritative session/roster accepted');
      assert.equal(ui.get('#workspace').hidden, false); assert.equal(ui.get('#staff-identity').textContent, 'New authoritative name');
      assert.equal(ui.get('#notification-email').textContent, 'admin@example.org', 'explicit save synchronizes the primary email without changing sign-in identity');
      ui.get('[data-view="profile"]').click(); await settle();
      assert.equal(ui.get('#notification-email').textContent, 'admin@example.org');
      ui.get('[data-view="queue"]').click(); await settle(); await ui.open();
      assert.equal(configurationReads, 1, 'staff roster mutation preserves the Title configuration cache');
      if (kind === 'Additional Copy') {
        await ui.closeDetail();
        ui.get('[data-view="additional-copies"]').click(); await settle();
        ui.get('[data-copy-status="closed"]').click(); await settle();
        await until(() => ui.get('#additional-copy-grid .grid-open'), 'closed Copy queue opener');
        ui.get('#additional-copy-grid .grid-open').click();
        await until(() => ui.get('#request-dialog').open, 'Copy opened');
      }
      ui.allowDiscard();
      [...ui.get('.action-bar').querySelectorAll('button')].find(button => button.textContent.includes('Permanently delete')).click();
      if (kind === 'Title') {
        const review = ui.get('.action-choice');
        assert.ok(review, 'Title delete opens its inline review');
        assert.equal(deletes, 0, 'opening the review does not delete');
        review.querySelector('button[type="submit"]').click();
      }
      await until(() => deletes === 1 && !ui.get('#request-dialog').open, 'explicit delete with accepted actorVersion');
    }, { delayedHistoryBack: true, role: 'admin', staff: { tenantId: 'same-actor', authenticationEmail: 'admin@example.org', organizationId: 2 }, status: 'closed',
      copyRequest: { status: 'closed', capabilities: { canDelete: true } } }));

  test(`external same-actor rowversion conflict refreshes ${kind} actorVersion without replay`, () =>
    fixture(kind === 'Title' ? `?stage=closed&scope=2&request=${id}` : '?stage=additional_copies&scope=2&copyStatus=closed&request=71', async ui => {
      const versions = [];
      ui.setApi(({ init }) => {
        if (init.method === 'DELETE') {
          versions.push(JSON.parse(init.body).actorVersion);
          if (versions.length === 1) return response(409, { code: 'actor_changed_since_preview', message: 'Actor changed since preview. Review before retrying.' });
          return response(200, { deleted: true });
        }
      });
      await until(() => ui.get('#request-dialog').open, 'closed detail');
      ui.setStaff({ version: 'external-v2', displayName: 'External metadata', notificationEmail: 'external@example.org' });
      ui.allowDiscard();
      const remove = () => [...ui.get('.action-bar').querySelectorAll('button')].find(button => button.textContent.includes('Permanently delete')).click();
      remove();
      if (kind === 'Title') {
        const firstReview = ui.get('.action-choice');
        assert.ok(firstReview, 'first delete attempt opens an inline review');
        assert.deepEqual(versions, [], 'opening the review does not dispatch DELETE');
        firstReview.querySelector('button[type="submit"]').click();
      }
      await until(() => /Actor changed since preview/.test(ui.get('#app-status').textContent), 'authoritative conflict reviewed');
      assert.deepEqual(versions, ['actor-v1'], 'no destructive replay after accepting a new preference revision');
      assert.equal(ui.get('#staff-identity').textContent, 'External metadata'); assert.equal(ui.get('#notification-email').textContent, 'external@example.org');
      if (kind === 'Title') {
        if (ui.get('.action-choice')) ui.get('.action-choice button:last-child').click();
        remove();
        const retryReview = ui.get('.action-choice');
        assert.ok(retryReview, 'deliberate retry opens a fresh inline review');
        retryReview.querySelector('button[type="submit"]').click();
      } else {
        remove();
      }
      await until(() => versions.length === 2 && !ui.get('#request-dialog').open, 'deliberate retry');
      assert.deepEqual(versions, ['actor-v1', 'external-v2']);
    }, { staff: { tenantId: 'external-revision', authenticationEmail: 'admin@example.org' }, status: 'closed',
      copyRequest: { status: 'closed', capabilities: { canDelete: true } } }));
}

for (const boundary of ['authenticationEmail', 'role', 'organizationId']) {
  test(`own Staff Access ${boundary} change follows the global identity/access boundary`, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      const targets = [];
      ui.setApi(({ pathname, init }) => {
        const current = ui.readStaff();
        if (pathname.endsWith('/users') && init.method === 'GET') return response(200, { users: [{ notificationEmail: null, ...current, active: true, userPrincipalName: current.authenticationEmail }] });
        if (pathname.endsWith('/audit')) return response(200, { data: [] });
        if (pathname.endsWith('/users/20') && init.method === 'PUT') {
          const body = JSON.parse(init.body);
          targets.push([body.role, body.organizationId]);
          ui.setStaff(boundary === 'authenticationEmail' ? { authenticationEmail: 'changed@example.org', version: 'access-v2' }
            : boundary === 'role' ? { role: 'staff', version: 'access-v2' } : { organizationId: 2, version: 'access-v2' });
          return response(200, { user: { ...ui.readStaff(), active: true, userPrincipalName: body.email, notificationEmail: body.email,
            displayName: body.displayName, role: body.role, organizationId: body.organizationId },
            cleanup: { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
        }
      });
      ui.get('[data-settings-panel="staff"]').click(); await until(() => ui.get('.settings-staff-row'), 'own roster');
      ui.get('.settings-staff-summary').click();
      const save = staffRowButton('20', 'Save changes');
      if (boundary === 'authenticationEmail') ui.edit('.settings-staff-row input[aria-label^="Email address"]', 'changed@example.org');
      else {
        const role = ui.get('.settings-staff-row select[aria-label^="Role"]'); role.value = 'staff';
        role.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
        save.click();
        const library = '.settings-staff-row select[aria-label^="Library"]';
        assert.match(staffDescription(ui.get(library)), /Select an active library/);
        assert.deepEqual(targets, [], 'Leaving System requires an explicit library');
        ui.edit(library, '2');
      }
      save.click();
      await until(() => ui.get('#workspace').hidden, 'identity boundary revokes the workspace');
      assert.deepEqual(targets, [boundary === 'authenticationEmail' ? ['super_admin', 1] : ['staff', 2]]);
      assert.match(ui.get('#signed-out-message').textContent, /Staff changes saved/, 'confirmed commit receipt survives access loss');
    }, { staff: { tenantId: 'access-boundary', authenticationEmail: 'admin@example.org' } }));
}

for (const status of [401, 403]) {
  test(`Polaris diagnostic ${status} follows the global session/access boundary`, () =>
    fixture('?stage=settings&settingsScope=system#settings-polaris', async ui => {
      ui.setApi(({ pathname }) => pathname.endsWith('/polaris/test') ? response(status, { code: 'staff_session_invalid', accessAllowed: false }) : undefined);
      ui.get('#btn-test-polaris').click(); await until(() => ui.get('#workspace').hidden, 'diagnostic access loss');
      assert.doesNotMatch(ui.get('#signed-out-message').textContent, /Settings change outcome is uncertain/);
    }, { staff: { tenantId: 'polaris-boundary', authenticationEmail: 'admin@example.org' } }));
}

test('programmatic Settings domain changes advance navigation consent without dirtying baseline population', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    ui.get('[data-view="settings"]').click();
    await until(() => !ui.get('#settings-form').hidden, 'clean Settings baseline');
    ui.get('[data-settings-panel="patron"]').click();
    assert.equal(protectedUnload(ui), false);
    ui.edit('#patron-login-note', 'Already dirty Settings');
    const accepted = ui.dom.window.location.href;
    let validateScope;
    ui.setApi(({ pathname }) => pathname.endsWith('/organizations')
      ? new Promise(resolve => { validateScope = resolve; }) : undefined);
    require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, message => { ui.confirms.push(message); return ui.confirms.length === 1; });
    ui.dom.window.history.go(-2);
    await until(() => validateScope, 'route validation pending after Settings consent');
    ui.get('#add-publication-option').click();
    validateScope(response(200, { code: 'ok', data: defaultOrganizations }));
    await until(() => ui.dom.window.location.href === accepted, 'new domain value retains the Settings source');
    assert.equal(ui.confirms.length, 2);
    assert.equal(ui.get('#patron-login-note').value, 'Already dirty Settings');
    assert.equal(protectedUnload(ui), true);
  }));

for (const review of ['unauthenticated', 'active', 'unavailable']) {
  test(`lost Sign Out response uses the HTTP session boundary when review is ${review}`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      let reviewing = false, reviewReads = 0;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/sign-out')) { reviewing = true; throw new Error('Response lost after cookie clear'); }
        if (reviewing && pathname.endsWith('/session')) {
          reviewReads++;
          if (review === 'unavailable') throw new Error('Session unavailable');
          return response(200, review === 'unauthenticated' ? { authenticated: false, accessAllowed: false }
            : { authenticated: true, accessAllowed: true, staff: ui.readStaff(), antiforgeryToken: 'fresh-token' });
        }
      });
      ui.get('#sign-out').click();
      await until(() => reviewReads && (review === 'active' ? /session is still active/.test(ui.get('#app-status').textContent)
        : ui.get('#workspace').hidden), 'authoritative Sign Out review completed');
      assert.equal(ui.get('#workspace').hidden, review !== 'active');
      if (review === 'unavailable') assert.match(ui.get('#signed-out-message').textContent, /Sign out result could not be confirmed/i);
      if (review === 'unauthenticated') assert.match(ui.get('#signed-out-message').textContent, /session ended|signed out/i);
      assert.doesNotMatch(ui.get('#signed-out-message').textContent, /did not complete/);
    }, { staff: { tenantId: 'audit-tenant', authenticationEmail: 'staff@example.org' } }));
}

test('same-actor Profile revision preserves an Operations attempt started before preference refresh', () =>
  fixture('?stage=operations', async ui => {
    let completeOperation, operationUrl;
    ui.setApi(({ pathname, parsed }) => {
      if (pathname.endsWith('/workflow/manual-runs')) operationUrl = parsed;
      if (pathname.endsWith('/workflow/manual-runs')) return new Promise(done => { completeOperation = done; });
      if (pathname.endsWith('/profile')) {
        ui.setStaff({ version: 'actor-v2', weeklyActionSummaryEmail: 'updated@example.org' });
        return response(200, { staff: ui.readStaff() });
      }
    });
    ui.get('#run-workflow-now').click(); await until(() => completeOperation, 'operation pending');
    ui.get('[data-view="profile"]').click(); await settle();
    ui.edit('#weekly-email', 'updated@example.org'); submitProfile(ui);
    await until(() => /Profile saved\./.test(ui.get('#app-status').textContent), 'preferences refreshed');
    completeOperation(response(202, queuedWorkflowAcknowledgement(operationUrl))); await settle();
    assert.equal(ui.params().get('stage'), 'profile');
    assert.equal(ui.get('#weekly-email').value, 'updated@example.org');
    ui.get('[data-view="operations"]').click(); await settle();
    assert.equal(ui.get('#run-workflow-now').disabled, false);
    assert.equal(JSON.parse(ui.dom.window.sessionStorage.getItem(operationStorageKey(ui.readStaff()))), operationUrl.searchParams.get('operationId'));
  }, { staff: profileStaff }));

// #353 pins current behavior before extraction. The two explicitly labelled
// limitations below are improved by the owning draft/controller phases.
test('characterization: declined editor Revert preserves both editor and inline draft', () =>
  fixture(`?request=${id}`, async ui => {
    const assignment = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    ui.edit('.edit-form input', 'Editor draft');
    actionButton('Revert changes', ui.get('.request-save-footer')).click();
    assert.equal(ui.get('.edit-form input').value, 'Editor draft');
    assert.equal(assignment.querySelector('select').value, '21');
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(protectedUnload(ui), true);
  }));

test('editor Revert preserves competing inline UI and its draft registration', () =>
  fixture(`?request=${id}`, async ui => {
    const assignment = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    ui.edit('.edit-form input', 'Editor draft');
    ui.allowDiscard(); actionButton('Revert changes', ui.get('.request-save-footer')).click(); await settle();
    assert.equal(assignment.isConnected, true);
    assert.equal(ui.get('.edit-form input').value, 'Saved title');
    assert.equal(protectedUnload(ui), true);
    actionButton('Claim').click(); await settle();
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(assignment.querySelector('select').value, '21');
    submitForm(ui, assignment); await until(() => !assignment.isConnected, 'retained inline draft submits');
    assert.equal(requestMutations(ui).length, 1);
  }));

test('Additional Copy reminder owns a guarded draft and explicit Cancel lifetime', () =>
  fixture(`?stage=pending_hold&request=${id}`, async ui => {
    const opener = actionButton('Additional copy'); opener.click();
    await until(() => ui.get('#additional-copy-create-dialog').open, 'copy preview');
    ui.get('#additional-copy-reminder').checked = true;
    ui.get('#additional-copy-reminder').dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
    assert.equal(protectedUnload(ui), true, 'changed reminder is an owned draft');
    ui.get('#cancel-additional-copy').click();
    assert.equal(ui.get('#additional-copy-create-dialog').open, false);
    assert.equal(ui.get('#additional-copy-reminder').checked, false);
    assert.equal(protectedUnload(ui), false, 'Cancel releases only the reminder registration');
    assert.equal(document.activeElement, actionButton('Additional copy'));
    assert.equal(requestMutations(ui).length, 0);
  }, { status: 'pending_hold' }));

test('Cancel Additional Copy reminder preserves a competing parent editor draft', () =>
  fixture(`?stage=pending_hold&request=${id}`, async ui => {
    await openCopyPreview(ui);
    ui.edit('.edit-form input', 'Parent draft');
    ui.get('#additional-copy-reminder').checked = true;
    ui.get('#cancel-additional-copy').click();
    assert.equal(ui.get('.edit-form input').value, 'Parent draft');
    assert.equal(protectedUnload(ui), true);
    assert.equal(requestMutations(ui).length, 0);
  }, { status: 'pending_hold' }));

test('Additional Copy preview cannot attach a newer source version to a stale parent', () =>
  fixture(`?stage=pending_hold&request=${id}`, async ui => {
    ui.setApi(({ pathname, init }) => pathname.endsWith('/additional-copy') && init.method === 'GET'
      ? response(200, { version: 'v2', bibid: 9001, openCount: 0 }) : undefined);
    actionButton('Additional copy').click();
    await until(() => /request changed.*Reload/i.test(ui.get('#app-status').textContent), 'preview detects invalidated parent');
    assert.equal(ui.get('#additional-copy-create-dialog').open, false);
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.dom.window.sessionStorage.getItem(copyStorageKey(actorA)), null);
  }, { status: 'pending_hold', staff: actorA }));

test('authoritative parent replacement disposes clean Copy child and its stale submit', () =>
  fixture(`?stage=pending_hold&request=${id}`, async ui => {
    await openCopyPreview(ui);
    actionButton('Claim').click();
    assert.equal(ui.get('.action-choice'), null, 'A parent review cannot replace the active Copy preview.');
    ui.get('#cancel-additional-copy').click();
    actionButton('Claim').click();
    approveTitleClaim(ui);
    await until(() => requestMutations(ui).length === 1 && !ui.get('.action-choice') &&
      !ui.get('#additional-copy-create-dialog').open, 'parent Claim commits and disposes child/review');
    assert.equal(protectedUnload(ui), false);
    submitCopy(ui); await settle();
    assert.equal(ui.calls.filter(call => call.init.method === 'POST' && call.url.endsWith('/additional-copy')).length, 0);
  }, { status: 'pending_hold', staff: actorA }));

test('characterization: definitive inline failure preserves values and competing registration', () =>
  fixture(`?request=${id}`, async ui => {
    const assignment = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.edit(`select[aria-label="${assignmentLabel}"]`, '21');
    ui.setOperation(() => response(400, { message: 'Assignment rejected' }));
    submitForm(ui, assignment);
    await until(() => /Assignment rejected/.test(ui.get('#app-status').textContent), 'definite failure');
    assert.equal(assignment.querySelector('select').value, '21');
    assert.equal(assignment.querySelector('select').disabled, false);
    assert.equal(protectedUnload(ui), true);
    actionButton('Claim').click(); await settle();
    assert.equal(requestMutations(ui).length, 1);
    assert.equal(ui.get('.action-choice'), null, 'the failed assignment remains the only active workflow panel');
  }));

test('characterization: clean open assignment is disposed on departure and cannot submit', () =>
  fixture(`?request=${id}`, async ui => {
    const assignment = await openInlineDraft(ui, 'Assign', assignmentLabel);
    ui.get('[data-view="profile"]').click(); await settle();
    assert.equal(ui.confirms.length, 0);
    assert.equal(assignment.isConnected, false);
    submitForm(ui, assignment); await settle();
    assert.equal(requestMutations(ui).length, 0);
    assert.equal(ui.get('#profile-view').hidden, false);
  }));

for (const view of ['additional-copies', 'settings']) {
  test(`characterization: Recent Requests from ${view} converges on title route`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      await ui.open(); await ui.closeDetail();
      ui.get(`[data-view="${view}"]`).click(); await settle();
      ui.get('#recent-request-list button').click();
      await until(() => ui.get('#request-dialog').open, 'recent detail');
      assert.equal(ui.params().get('request'), id);
      assert.equal(ui.params().get('stage'), 'suggestion');
      assert.equal(ui.get('#queue-view').hidden, false);
      assert.equal(ui.get('#additional-copy-view').hidden, true);
      assert.equal(ui.get('#settings-view').hidden, true);
    }, { staff: { ...actorA, authenticationEmail: 'staff@example.org' } }));
}

test('Suggestion lookup returning exactly to baseline releases its draft guard', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    ui.get('#new-suggestion').click(); await settle();
    ui.edit('input[aria-label="Patron barcode or name"]', 'Unsaved patron');
    assert.equal(protectedUnload(ui), true);
    ui.edit('input[aria-label="Patron barcode or name"]', '');
    assert.equal(protectedUnload(ui), false);
    ui.get('#close-staff-suggestion').click(); await settle();
    assert.equal(ui.get('#staff-suggestion-dialog').open, false);
    assert.equal(ui.confirms.length, 0);
  }));

for (const [parameter, value] of [['stage', 'new'], ['status', 'submitted']]) {
  test(`legacy Title detail preserves the supported ${parameter}=${value} alias and unrelated URL context`, () =>
    fixture(`?${parameter}=${value}&request=${id}&marker=legacy#details`, async ui => {
      assert.equal(ui.params().get(parameter), value);
      assert.equal(ui.params().get('marker'), 'legacy');
      assert.equal(ui.dom.window.location.hash, '#details');
      assert.equal(ui.get('#request-dialog').open, true);
      assert.equal(ui.get('#queue-view').hidden, false);
    }));
}

for (const copy of [false, true]) {
  const view = copy ? 'additional-copies' : 'queue';
  const grid = copy ? '#additional-copy-grid' : '#request-grid';
  const filter = copy ? '#additional-copy-claim-filter' : '#claim-filter';
  for (const change of ['cleanup', 'profile', 'roster only', 'failed cleanup review', 'unconfirmed cleanup review']) {
    test(`authoritative projections: ${view} after Staff Access ${change}`, () =>
      fixture(`?stage=${copy ? 'additional_copies' : 'suggestion'}&scope=2`, async ui => {
        let committed = false, queueReads = 0;
        const staffB = { id: '21', displayName: 'Staff B', userPrincipalName: 'b@example.org', notificationEmail: 'b@example.org',
          role: 'staff', organizationId: 2, active: true, version: 'b-v1' };
        ui.setApi(({ pathname, init }) => {
          if (pathname.endsWith('/users') && init.method === 'GET') {
            if (committed && change === 'failed cleanup review') return response(503, { message: 'Roster unavailable' });
            return response(200, { users: [{ ...staffB, active: !committed || change === 'profile' }] });
          }
          if (pathname.endsWith('/audit')) return response(200, { data: [] });
          if (pathname.endsWith('/users/21') && ['DELETE', 'PUT'].includes(init.method)) {
            committed = true;
            if (change === 'unconfirmed cleanup review') return response(503, { message: 'Committed response lost' });
            const body = JSON.parse(init.body);
            return response(200, { user: { ...staffB, active: init.method !== 'DELETE',
              ...(init.method === 'PUT' ? { userPrincipalName: body.email, notificationEmail: body.email,
                displayName: body.displayName, role: body.role, organizationId: body.organizationId } : {}) },
              cleanup: init.method === 'DELETE'
                ? { rulesDeactivated: 0, openTitleClaimsCleared: 1, openAdditionalCopyClaimsCleared: 1 }
                : { rulesDeactivated: 0, openTitleClaimsCleared: 0, openAdditionalCopyClaimsCleared: 0 } });
          }
          if (pathname.endsWith(copy ? '/additional-copies' : '/title-requests/queue')) {
            queueReads++;
            const item = copy ? ui.readCopyRequest() : ui.readRequest();
            return response(200, { scope: '2', status: 'open',
              organizations: [{ id: 2, name: 'Library A', organizationCodeId: 2 }],
              availableLibraries: [{ id: 2, name: 'Library A', organizationCodeId: 2 }],
              items: [{ ...item, claimedByStaffUserId: change === 'profile' ? '21' : null,
                claimedByDisplayName: change === 'profile' ? 'Renamed Staff B' : null }] });
          }
        });
        await until(() => /Staff B/.test(ui.get(grid).textContent), 'original claim projection loaded');
        ui.get('[data-view="settings"]').click();
        await until(() => !ui.get('#settings-form').hidden, 'Settings loaded');
        ui.get('[data-settings-panel="staff"]').click();
        await until(() => ui.get('.settings-staff-row'), 'Staff B roster loaded');
        ui.get('.settings-staff-summary').click();
        if (change !== 'roster only') {
          ui.allowDiscard();
          if (change === 'profile') ui.edit('.settings-staff-row input[aria-label^="Display name"]', 'Renamed Staff B');
          [...ui.get('.settings-staff-row').querySelectorAll('button')]
            .find(button => button.textContent === (change === 'profile' ? 'Save changes' : 'Deactivate')).click();
          await until(() => committed && !ui.get('#settings-form').hasAttribute('aria-busy') &&
            /deactivated|changes saved|uncertain/.test(ui.get('#staff-access-status').textContent + ui.get('#settings-message').textContent), 'Staff Access committed and review settled');
          if (change === 'unconfirmed cleanup review') {
            assert.equal(actionable(ui.get('#staff-refresh')), false);
            available(ui.get('#settings-refresh')).click();
            await until(() => !ui.get('#staff-refresh').disabled && !ui.get('#settings-form').inert &&
              !ui.get('#settings-form').hasAttribute('aria-busy'), 'uncertain mutation authoritatively reviewed');
          }
        }
        ui.get(`[data-view="${view}"]`).click();
        await settle();
        if (change === 'roster only') {
          assert.equal(queueReads, 0, 'ordinary roster review preserves the loaded queue');
          assert.match(ui.get(grid).textContent, /Staff B/);
          return;
        }
        await until(() => queueReads === 1, 'same-scope queue refreshed after committed Staff Access');
        await until(() => ui.get(grid).textContent.includes(change === 'profile' ? 'Renamed Staff B' : 'Unclaimed'), 'fresh claim presentation');
        if (change === 'profile') return;
        ui.get(filter).value = 'mine'; ui.get(filter).dispatchEvent(new ui.dom.window.Event('change'));
        await until(() => !ui.get(`${grid} .grid-open`), 'Mine excludes the cleared claim');
        ui.get(filter).value = 'unclaimed'; ui.get(filter).dispatchEvent(new ui.dom.window.Event('change'));
        await until(() => ui.get(`${grid} .grid-open`), 'Unclaimed includes the refreshed claim');
        assert.doesNotMatch(ui.get(grid).textContent, /Staff B/);
      }, { request: { claimedByStaffUserId: '21', claimedByDisplayName: 'Staff B' },
        copyRequest: { claimedByStaffUserId: '21', claimedByDisplayName: 'Staff B' } }));
  }
  for (const uncertain of [false, true]) {
    test(`authoritative projections: ${view} configuration ${uncertain ? 'uncertain review' : 'commit'} survives failed queue refresh`, () =>
      fixture('?stage=settings&settingsScope=system', async ui => {
        let changed = false, available = false, queueReads = 0;
        ui.setApi(({ pathname, init }) => {
          if (pathname.endsWith('/settings') && init.method === 'POST') {
            changed = true;
            return uncertain
              ? response(503, { data: { version: 'v2' }, message: 'Lost configuration response' })
              : response(200, { code: 'saved', data: { orgId: 'system', version: 'v2' } });
          }
          if (pathname.endsWith(copy ? '/additional-copies' : '/title-requests/queue')) {
            queueReads++;
            if (changed && !available) return response(503, { message: 'Queue review unavailable' });
            return response(200, { scope: 'all', status: 'open',
              organizations: [{ id: 2, name: 'Library A', organizationCodeId: 2 }],
              availableLibraries: [{ id: 2, name: 'Library A', organizationCodeId: 2 }],
              items: [{ ...(copy ? ui.readCopyRequest() : ui.readRequest()), title: changed ? 'Reviewed request' : 'Before configuration commit' }] });
          }
        });
        await until(() => !ui.get('#settings-form').hidden, 'Settings loaded');
        ui.get(`[data-view="${view}"]`).click();
        await until(() => /Before configuration commit/.test(ui.get(grid).textContent), 'pre-change queue');
        ui.get('[data-view="settings"]').click(); await settle();
        ui.edit('#patron-login-note', 'New configuration');
        ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
        await until(() => changed && !ui.get('#settings-form').hasAttribute('aria-busy'), 'configuration attempt settled');
        if (uncertain) {
          ui.allowDiscard();
          ui.get('#settings-refresh').click();
          await until(() => !ui.get('#settings-form').inert, 'uncertain configuration authoritatively reviewed');
        }
        assert.equal(ui.get(`${grid} .grid-open`), null, 'affected pre-change projection retired');
        const before = queueReads;
        ui.get(`[data-view="${view}"]`).click();
        await until(() => queueReads > before && /Queue review unavailable/.test(ui.get('#app-status').textContent), 'same-scope failed refresh presented');
        assert.equal(ui.get(`${grid} .grid-open`), null);
        assert.doesNotMatch(ui.get(grid).textContent, /Before configuration commit/);
        assert.match(ui.get(copy ? '#additional-copy-summary' : '#status-count-state').textContent, /unavailable/i);
        assert.equal(ui.get(copy ? '#additional-copy-summary' : '#status-count-state').hidden, false);
        assert.equal(ui.get(copy ? '#additional-copy-empty' : '#queue-empty').hidden, true);
        available = true; ui.get(copy ? '#refresh-additional-copies' : '#refresh-queue').click();
        await until(() => /Reviewed request/.test(ui.get(grid).textContent), 'explicit retry renders fresh data');
        if (copy) assert.equal(ui.get('#additional-copy-summary').hidden, true);
      }, { request: { title: 'Before configuration commit' }, copyRequest: {} }));
  }
  for (const settingsScope of ['2', '3', 'system', '1']) {
    test(`authoritative projections: ${view} configuration scope ${settingsScope}`, () =>
      fixture(`?stage=settings&settingsScope=${settingsScope}`, async ui => {
        let committed = false, queueReads = 0;
        ui.setApi(({ pathname, init, parsed }) => {
          if (pathname.endsWith('/settings') && init.method === 'POST') {
            committed = true;
            return response(200, { code: 'saved', data: { orgId: JSON.parse(init.body).orgId, version: 'v2' } });
          }
          const item = copy ? ui.readCopyRequest() : ui.readRequest();
          if (!copy && pathname.endsWith(`/title-requests/${item.id}`)) {
            return response(200, { ...item,
              workflowContext: { outstandingTimeoutEnabled: true, outstandingTimeoutDays: committed ? 9 : 5 } });
          }
          if (pathname.endsWith(copy ? '/additional-copies' : '/title-requests/queue')) {
            queueReads++;
            return response(200, { scope: parsed.searchParams.get('scope'), status: 'open',
              organizations: [{ id: 2, name: 'Library A', organizationCodeId: 2 }],
              availableLibraries: [{ id: 2, name: 'Library A', organizationCodeId: 2 }],
              items: [{ ...item, formatLabel: committed ? 'New format' : 'Old format',
                workflowContext: { outstandingTimeoutEnabled: true, outstandingTimeoutDays: committed ? 9 : 5 },
                timeoutContext: { enabled: true, days: committed ? 9 : 5 } }] });
          }
        });
        await until(() => !ui.get('#settings-form').hidden, 'Settings configuration loaded');
        ui.get('[data-view="queue"]').click();
        await until(() => ui.get('#library-scope option[value="2"]'), 'operational choices loaded');
        ui.get('#library-scope').value = '2'; ui.get('#library-scope').dispatchEvent(new ui.dom.window.Event('change'));
        await settle();
        if (copy) ui.get('[data-view="additional-copies"]').click();
        await until(() => /Old format/.test(ui.get(grid).textContent), 'original workflow DTO');
        ui.get('[data-view="settings"]').click(); await settle();
        if (['2', '3'].includes(settingsScope)) {

        }
        const before = queueReads;
        ui.edit('#patron-login-note', 'Committed configuration');
        ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
        await until(() => committed && !ui.get('#settings-form').inert, 'configuration committed and reviewed');
        ui.get(`[data-view="${view}"]`).click(); await settle();
        if (settingsScope === '3') {
          assert.equal(queueReads, before, 'unaffected library projection stays loaded');
          assert.match(ui.get(grid).textContent, /Old format/);
        } else {
          await until(() => queueReads === before + 1 && /New format/.test(ui.get(grid).textContent), 'affected same-scope DTO refreshed');
          if (copy) {
            assert.match(ui.get(grid).textContent, /9 days/);
            assert.doesNotMatch(ui.get(grid).textContent, /Old format|5 days/);
          } else {
            await ui.open();
            await until(() => /Suggestion timeout: 9 days/.test(ui.get('#request-dialog-body .workflow-context')?.textContent || ''),
              'per-request workflow details use the refreshed configuration');
            assert.doesNotMatch(ui.get('#request-dialog-body').textContent, /Old format|5 days/);
            await ui.closeDetail();
          }
        }
      }, { copyRequest: {} }));
  }
  for (const failed of [false, true]) {
    test(`authoritative projections: ${view} current-library deactivation${failed ? ' with failed refresh' : ''}`, () =>
      fixture(`?stage=${copy ? 'additional_copies' : 'suggestion'}&scope=2&marker=keep#anchor`, async ui => {
        let committed = false, queueReads = 0;
        const libraries = () => [libraryOrganization(2, 'Library A', !committed),
          libraryOrganization(3, 'Library B')];
        const catalog = () => organizationCatalog(libraries());
        ui.setApi(({ pathname, init, parsed }) => {
          if (pathname.endsWith('/organizations')) {
            const rows = catalog(); ui.setOrganizations(rows); return response(200, { code: 'ok', data: rows });
          }
          if (pathname.endsWith('/organizations/2/deactivate')) {
            committed = true; ui.setOrganizations(catalog()); return response(200, { code: 'deactivated', data: {
              organizationId: 2, revokedPatronSessions: 0, version: 'org-2-v2'
            } });
          }
          if (pathname.endsWith('/settings') && committed && failed) return response(503, { message: 'Settings unavailable' });
          if (pathname.endsWith('/title-requests/queue') || pathname.endsWith('/additional-copies')) {
            queueReads++;
            if (failed) return response(503, { message: 'Queue unavailable after confirmed deactivation' });
            assert.equal(parsed.searchParams.get('scope'), 'all', 'invalid scope is retired before queue read');
            return response(200, { scope: 'all', status: 'open', items: [],
              organizations: libraries().filter(item => item.isActive), availableLibraries: libraries().filter(item => item.isActive) });
          }
        });
        await until(() => ui.get(`${grid} .grid-open`), 'pre-commit queue snapshot');
        ui.get('[data-view="operations"]').click(); await settle();
        ui.get('#operations-scope').value = '2'; ui.get('#operations-scope').dispatchEvent(new ui.dom.window.Event('change'));
        await settle();
        ui.get('[data-view="settings"]').click();
        await until(() => participationSwitch(ui, 2)?.getAttribute('aria-checked') === 'true', 'active participation control');
        ui.get('#settings-nav-polaris').click();
        ui.allowDiscard(); participationSwitch(ui, 2).click();
        await until(() => committed && !ui.get('#settings-refresh').disabled &&
          /deactivated/.test(ui.get('#settings-message').textContent), 'participation commit settled');
        assert.equal(ui.get(`${grid} .grid-open`), null, 'commit immediately retires invalid rows');
        assert.equal(ui.get('#library-scope option[value="2"]'), null, 'cached Title choices retired');
        assert.equal(ui.get('#additional-copy-library-scope option[value="2"]'), null, 'cached Copy choices retired');
        assert.equal(ui.get('#operations-scope option[value="2"]'), null, 'Operations choice retired');
        assert.equal(ui.get('#operations-scope').value, 'all', 'Operations selection canonicalized');
        ui.get(`[data-view="${view}"]`).click();
        await until(() => !ui.get(copy ? '#additional-copy-view' : '#queue-view').hidden && queueReads > 0,
          'queue navigation committed and refresh attempted');
        assert.equal(ui.params().get('scope'), 'all');
        assert.equal(ui.params().get('marker'), 'keep');
        assert.equal(ui.get(`${grid} .grid-open`), null, 'failed refresh cannot resurrect invalid rows');
        ui.get('#new-suggestion').click(); await until(() => ui.get('#staff-suggestion-dialog').open, 'New Suggestion opened');
        assert.equal(ui.get('[aria-label="Servicing library"] option[value="2"]'), null);
        ui.get('#close-staff-suggestion').click();
        ui.get('[data-view="operations"]').click(); await settle();
        assert.equal(ui.get('#operations-scope option[value="2"]'), null);
      }, { copyRequest: {} }));
  }
}

for (const action of ['activation', 'sync']) {
  test(`authoritative projections: ${action} refreshes operational library choices and labels`, () =>
    fixture('?stage=suggestion&scope=2', async ui => {
      let committed = false;
      const libraries = () => [libraryOrganization(2, committed ? 'Renamed Library A' : 'Library A'),
        libraryOrganization(3, 'New Library B', committed)];
      const catalog = () => organizationCatalog(libraries());
      ui.setApi(({ pathname, parsed }) => {
        if (pathname.endsWith('/organizations')) {
          const rows = catalog(); ui.setOrganizations(rows); return response(200, { code: 'ok', data: rows });
        }
        if (pathname.endsWith('/organizations/3/activate')) {
          committed = true; ui.setOrganizations(catalog()); return response(200, { code: 'activated', data: {
            organizationId: 3, revokedPatronSessions: 0, version: 'org-3-v2'
          } });
        }
        if (pathname.endsWith('/organizations/sync')) {
          committed = true; ui.setOrganizations(catalog()); return response(200, { code: 'synced', data: {
            received: 3, changed: 2
          } });
        }
        if (pathname.endsWith('/title-requests/queue')) return response(200, {
          scope: parsed.searchParams.get('scope'), items: [ui.readRequest()], organizations: libraries().filter(item => item.isActive) });
      });
      await until(() => ui.get('#request-grid .grid-open'), 'initial operational queue');
      assert.equal(ui.get('#library-scope option[value="3"]'), null);
      ui.get('[data-view="settings"]').click();
      await until(() => participationSwitch(ui, 3)?.getAttribute('aria-checked') === 'false', 'inactive library listed in Settings');
      ui.get('#settings-nav-polaris').click();
      ui.allowDiscard();
      const control = action === 'activation' ? participationSwitch(ui, 3) : ui.get('#btn-sync-organizations');
      control.click();
      await until(() => committed && !ui.get('#settings-form').hasAttribute('aria-busy'), 'catalog change settled');
      ui.get('[data-view="queue"]').click();
      await until(() => !ui.get('#queue-view').hidden && ui.get('#library-scope option[value="3"]'), 'Requests entered with reviewed library choices');
      assert.equal(ui.get('#library-scope option[value="2"]').textContent, 'Renamed Library A');
      assert.equal(ui.params().get('scope'), '2', 'still-active operational scope preserved');
      assert.equal(ui.get('#additional-copy-library-scope option[value="3"]').textContent, 'New Library B');
      assert.equal(ui.get('#operations-scope option[value="3"]').textContent, 'New Library B');
      ui.get('#new-suggestion').click(); await until(() => ui.get('#staff-suggestion-dialog').open, 'New Suggestion opened');
      assert.equal(ui.get('[aria-label="Servicing library"] option[value="3"]').textContent, 'New Library B');
      }, { organizations: organizationCatalog([
        libraryOrganization(2, 'Library A'), libraryOrganization(3, 'New Library B', false)
      ]) }));
}

for (const invalid of [
  { action: 'sync', body: { code: 'synced', data: { received: 3, changed: -1 } } },
  { action: 'sync', body: { code: 'synced', data: { received: '3', changed: 2 } } },
  { action: 'sync', body: { code: 'activated', data: { received: 3, changed: 2 } } },
  { action: 'activation', body: { code: 'activated', data: { organizationId: 4, revokedPatronSessions: 0, version: 'org-v2' } } },
  { action: 'activation', body: { code: 'activated', data: { organizationId: 3, revokedPatronSessions: -1, version: 'org-v2' } } },
  { action: 'activation', body: { code: 'activated', data: { organizationId: 3, revokedPatronSessions: 0, version: '' } } }
]) {
  test(`organization ${invalid.action} rejects an invalid success acknowledgement`, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      let mutations = 0;
      const organizationsBefore = ui.calls.filter(call => new URL(call.url, 'https://localhost').pathname.endsWith('/organizations')).length;
      ui.setApi(({ pathname }) => {
        if (pathname.endsWith('/organizations/sync') || pathname.endsWith('/organizations/3/activate')) {
          mutations++;
          return response(200, invalid.body);
        }
      });
      if (invalid.action === 'activation') {
        await until(() => participationSwitch(ui, 3)?.getAttribute('aria-checked') === 'false', 'inactive participation control');
        ui.get('#settings-nav-polaris').click();
        ui.allowDiscard();
        participationSwitch(ui, 3).click();
      } else {
        await until(() => !ui.get('#settings-form').hidden, 'system settings loaded');
        ui.get('#btn-sync-organizations').click();
      }
      await until(() => mutations === 1 && !ui.get('#settings-form').hasAttribute('aria-busy'),
        'invalid acknowledgement leaves the command attempt settled');
      assert.equal(mutations, 1);
      assert.equal(ui.calls.filter(call => new URL(call.url, 'https://localhost').pathname.endsWith('/organizations')).length,
        organizationsBefore, 'an invalid acknowledgement does not accept or refresh the organization catalog');
      const operationFeedback = ui.get(invalid.action === 'sync' ? '#organizations-sync-result' : '#settings-message');
      assert.doesNotMatch(operationFeedback.textContent,
        invalid.action === 'sync' ? /synchronized/i : /activated/i,
        'invalid data cannot present the operation as committed');
      assert.match(operationFeedback.textContent, /uncertain|confirm/i,
        'the invalid 2xx requires an authoritative reload before retry');
      if (invalid.action === 'sync') {
        assert.equal(operationFeedback.textContent,
          'Organization synchronization outcome is uncertain. Reload current values before retrying.',
          'sync reports its uncertain result in the operation-specific live feedback');
        assert.equal(ui.get('#polaris-action-announcement').textContent, operationFeedback.textContent,
          'the operation-specific result is announced outside the inert Settings form');
      }
      assert.equal(ui.get('#settings-save-title').textContent, 'Outcome uncertain; reload needed',
        'the invalid acknowledgement retains the global recovery barrier');
      assert.equal(ui.get('#settings-form').inert, true,
        'the settings editor stays inert until authoritative reload');
      if (invalid.action === 'activation') {
        assert.equal(participationSwitch(ui, 3).getAttribute('aria-checked'), 'false');
        participationSwitch(ui, 3).click();
      } else {
        ui.get('#btn-sync-organizations').click();
      }
      await settle();
      assert.equal(mutations, 1, 'an unconfirmed organization mutation is never blindly replayed');
    }, { organizations: organizationCatalog([
      libraryOrganization(2, 'Library A'), libraryOrganization(3, 'Library B', false)
    ]) }));
}

test('authoritative projections: unavailable organization review keeps retired rows unavailable until retry', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    let committed = false, available = false, queueReads = 0;
    const catalog = () => organizationCatalog([
      libraryOrganization(2, 'Library A', !committed), libraryOrganization(3, 'Library B')
    ]);
    ui.setApi(({ pathname, parsed }) => {
      if (pathname.endsWith('/organizations') && committed) {
        if (!available) return response(503, { message: 'Catalog unavailable' });
        const rows = catalog(); ui.setOrganizations(rows); return response(200, { code: 'ok', data: rows });
      }
      if (pathname.endsWith('/organizations/sync')) {
        committed = true; ui.setOrganizations(catalog()); return response(200, { code: 'synced', data: { received: 3, changed: 1 } });
      }
      if (pathname.endsWith('/title-requests/queue')) {
        queueReads++;
        assert.equal(parsed.searchParams.get('scope'), 'all');
        return response(200, { scope: 'all', items: [], organizations: [{ id: 3, name: 'Library B', organizationCodeId: 2 }] });
      }
    });
    await until(() => ui.get('#request-grid .grid-open'), 'pre-sync rows');
    ui.get('[data-view="settings"]').click(); await until(() => !ui.get('#settings-form').hidden, 'Settings loaded');
    ui.get('#btn-sync-organizations').click();
    await until(() => committed && !ui.get('#settings-form').hasAttribute('aria-busy'), 'sync commit and failed review settled');
    ui.get('[data-view="queue"]').click();
    await until(() => /Operational libraries could not be reviewed/.test(ui.get('#app-status').textContent), 'catalog failure presented');
    assert.equal(ui.get('#request-grid .grid-open'), null);
    assert.equal(ui.get('#library-scope option[value="2"]'), null);
    assert.equal(queueReads, 0, 'invalid scope cannot dispatch a queue read without authoritative review');
    available = true; ui.get('[data-view="queue"]').click();
    await until(() => queueReads === 1 && !ui.get('#queue-view').hidden, 'retry canonically enters the available queue');
    assert.equal(ui.params().get('scope'), 'all');
    assert.equal(ui.get('#request-grid .grid-open'), null);
  }));

test('authoritative projections: canonical participation retires the selected library despite failed Settings reload', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    let committed = false;
    const catalog = () => organizationCatalog([
      libraryOrganization(2, 'Library A', !committed), libraryOrganization(3, 'Library B')
    ]);
    ui.setApi(({ pathname, init, parsed }) => {
      if (pathname.endsWith('/organizations')) {
        const rows = catalog(); ui.setOrganizations(rows); return response(200, { code: 'ok', data: rows });
      }
      if (pathname.endsWith('/organizations/2/deactivate') && init.method === 'POST') {
        assert.deepEqual(JSON.parse(init.body), { version: 'org-2-v1' });
        committed = true; ui.setOrganizations(catalog()); return response(200, { code: 'deactivated', data: {
          organizationId: 2, revokedPatronSessions: 0, version: 'org-2-v2'
        } });
      }
      if (pathname.endsWith('/settings') && committed) return response(503, { message: 'Settings reload unavailable' });
      if (pathname.endsWith('/title-requests/queue')) {
        assert.equal(parsed.searchParams.get('scope'), 'all');
        return response(200, { scope: 'all', items: [], organizations: [{ id: 3, name: 'Library B', organizationCodeId: 2 }] });
      }
    });
    await until(() => ui.get('#request-grid .grid-open'), 'pre-save operational rows');
    ui.get('[data-view="settings"]').click(); await until(() => !ui.get('#settings-form').hidden, 'system Settings loaded');
    ui.get('#settings-nav-polaris').click();
    ui.allowDiscard(); participationSwitch(ui, 2).click();
    await until(() => committed && !ui.get('#settings-form').hasAttribute('aria-busy'), 'canonical participation committed');
    assert.equal(ui.get('#request-grid .grid-open'), null);
    assert.equal(ui.get('#library-scope option[value="2"]'), null);
    ui.get('[data-view="queue"]').click();
    await until(() => ui.params().get('stage') === 'suggestion' && ui.params().get('scope') === 'all', 'participation save repairs the accepted queue route');
    assert.equal(ui.get('#operations-scope option[value="2"]'), null);
    assert.equal(ui.get('#request-grid .grid-open'), null);
  }));

for (const outcome of ['failed load', 'changed draft decline', 'changed draft accept']) {
  test(`ownership transfer: initial Settings entry ${outcome}`, () =>
    fixture('?stage=profile&marker=keep#anchor', async ui => {
      ui.edit('#weekly-email', 'Profile source draft'); ui.allowDiscard();
      const url = ui.dom.window.location.href; let complete;
      ui.setApi(({ pathname }) => pathname.endsWith('/settings')
        ? new Promise(resolve => { complete = resolve; }) : undefined);
      ui.get('[data-view="settings"]').click(); await until(() => complete, 'Settings target pending');
      assert.equal(ui.get('#profile-view').hidden, false);
      assert.equal(ui.get('#weekly-email').value, 'Profile source draft'); assert.equal(protectedUnload(ui), true);
      if (outcome === 'failed load') {
        complete(response(500, { message: 'Settings target unavailable' }));
        await until(() => /Settings target unavailable/.test(ui.get('#app-status').textContent), 'Settings failure announced');
        assert.equal(ui.get('#profile-view').hidden, false); assert.equal(ui.dom.window.location.href, url);
        assert.equal(ui.get('#weekly-email').value, 'Profile source draft'); assert.equal(protectedUnload(ui), true);
        ui.setApi(null); ui.get('[data-view="settings"]').click();
        await until(() => !ui.get('#settings-view').hidden && !ui.get('#settings-form').hidden, 'later Settings success commits');
        assert.equal(protectedUnload(ui), false);
      } else {
        ui.edit('#weekly-email', 'New Profile draft'); const initial = ui.confirms.length, accept = outcome.endsWith('accept');
        require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, message => { ui.confirms.push(message); return accept; });
        complete(response(200, settingsSnapshot('system', defaultOrganizations)));
        await until(() => ui.confirms.length === initial + 1, 'Settings load requires fresh consent'); await settle();
        assert.equal(ui.get('#profile-view').hidden, accept);
        if (!accept) {
          assert.equal(ui.get('#weekly-email').value, 'New Profile draft'); assert.equal(ui.dom.window.location.href, url);
          assert.equal(protectedUnload(ui), true);
        } else assert.equal(ui.params().get('stage'), 'settings');
      }
    }));
}

for (const type of ['title', 'copy']) {
  for (const failure of ['detail', 'queue']) {
    test(`ownership transfer: history ${type} failed ${failure} restores the source`, () =>
      fixture(type === 'title' ? `?stage=suggestion&scope=2&request=${id}` : '?stage=additional_copies&scope=2&request=71', async ui => {
        await until(() => ui.get('#request-dialog').open, 'initial detail ready');
        ui.get('[data-view="profile"]').click(); await settle(); ui.edit('#weekly-email', 'History source draft'); ui.allowDiscard();
        const url = ui.dom.window.location.href;
        const path = type === 'title' ? '/title-requests' : '/additional-copies';
        ui.setApi(({ pathname }) => pathname.endsWith(failure === 'detail' ? `${path}/${type === 'title' ? id : '71'}` : type === 'title' ? path + '/queue' : path)
          ? response(500, { message: 'History target unavailable' }) : undefined);
        await ui.back(); await until(() => ui.dom.window.location.href === url, 'accepted source history restored');
        assert.equal(ui.get('#profile-view').hidden, false); assert.equal(ui.get('#weekly-email').value, 'History source draft');
        assert.equal(ui.get('#request-dialog').open, false); assert.equal(protectedUnload(ui), true);
        ui.setApi(null); await ui.back(); await until(() => ui.get('#request-dialog').open, 'successful traversal commits');
        assert.equal(ui.get('#profile-view').hidden, true); assert.equal(protectedUnload(ui), false);
      }, { copyRequest: {} }));
  }
}

test('history detail revalidates same-status rows and refuses a different version', () =>
  fixture(`?stage=suggestion&scope=2&request=${id}`, async ui => {
    const filter = ui.get('#claim-filter');
    filter.value = 'unclaimed'; filter.dispatchEvent(new ui.dom.window.Event('change'));
    ui.get('[data-view="profile"]').click(); await settle();
    const source = ui.dom.window.location.href;
    ui.edit('#weekly-email', 'Keep this draft'); ui.allowDiscard();
    const updated = { ...ui.readRequest(), title: 'Edited title', version: 'v2', claimedByStaffUserId: '20' };
    let queue;
    ui.setApi(({ pathname }) => {
      if (pathname.endsWith(`/title-requests/${id}`)) return response(200, updated);
      if (pathname.endsWith('/title-requests/queue')) return new Promise(resolve => { queue = resolve; });
    });
    await ui.back(); await until(() => queue, 'fresh validation requested for unchanged status');
    queue(response(200, { scope: '2', items: [ui.readRequest()], organizations: defaultOrganizations }));
    await until(() => ui.dom.window.location.href === source, 'mismatched target rejected');
    assert.equal(ui.get('#weekly-email').value, 'Keep this draft');
    assert.equal(ui.get('#request-dialog').open, false);
    assert.equal(ui.get('#requests-count').textContent, ' (1)');
    queue = null;
    await ui.back(); await until(() => queue, 'new queue validation on retry');
    queue(response(200, { scope: '2', items: [updated], organizations: defaultOrganizations }));
    await until(() => ui.get('#request-dialog').open, 'matching detail and queue accepted');
    assert.match(ui.get('#request-dialog').textContent, /Edited title/);
    assert.equal(ui.get('#requests-count').textContent, ' (0)');
    assert.equal(protectedUnload(ui), false);
  }));

test('ownership transfer: duplicate target failure retains the Suggestion owner', () =>
  fixture('?stage=suggestion&scope=2', async ui => {
    ui.get('#new-suggestion').click(); await settle();
    const scope = ui.get('[aria-label="Servicing library"]');
    scope.value = '3'; scope.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
    ui.edit('[aria-label="Patron barcode or name"]', '20000000000001');
    ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => ui.get('.staff-suggestion-fields'), 'Suggestion editor ready');
    const field = '.staff-suggestion-fields input[maxlength="500"]'; ui.edit(field, 'Exact duplicate draft');
    ui.get('#staff-suggestion-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => ui.get('.staff-suggestion-conflict button'), 'duplicate conflict ready');
    const url = ui.dom.window.location.href; ui.allowDiscard();
    ui.setApi(({ pathname }) => pathname.endsWith(`/title-requests/${id}`)
      ? response(500, { message: 'Duplicate target unavailable' }) : undefined);
    ui.get('.staff-suggestion-conflict button').click();
    await until(() => /Duplicate target unavailable/.test(ui.get('#app-status').textContent), 'duplicate failure announced');
    assert.equal(ui.get('#staff-suggestion-dialog').open, true); assert.equal(ui.get(field).value, 'Exact duplicate draft');
    assert.equal(ui.get('#request-dialog').open, false); assert.equal(ui.dom.window.location.href, url);
    assert.equal(protectedUnload(ui), true);
    ui.setApi(null); ui.get('.staff-suggestion-conflict button').click();
    await until(() => ui.get('#request-dialog').open, 'duplicate retry commits');
    assert.equal(ui.get('#staff-suggestion-dialog').open, false); assert.equal(protectedUnload(ui), false);
  }, { requestLibrary: 3 }));

for (const source of ['profile', 'settings']) {
  for (const failure of ['server', 'transport', 'missing']) {
    test(`ownership transfer: ${source} Recent Request ${failure} preserves the source`, () =>
      fixture('?stage=suggestion&scope=2&marker=keep#anchor', async ui => {
        await ui.open(); await ui.closeDetail();
        ui.get(`[data-view="${source}"]`).click(); await settle();
        if (source === 'settings') await until(() => !ui.get('#settings-form').hidden, 'Settings ready');
        const field = source === 'profile' ? '#weekly-email' : '#patron-login-note';
        ui.edit(field, 'Exact unsaved draft'); ui.allowDiscard();
        const url = ui.dom.window.location.href;
        ui.setApi(({ pathname }) => {
          if (!pathname.endsWith(`/title-requests/${id}`)) return;
          if (failure === 'transport') throw new Error('Target transport failed');
          return response(failure === 'missing' ? 404 : 500, { message: 'Target unavailable' });
        });
        ui.get('#recent-request-list button').click();
        await until(() => /unavailable|no longer available|transport failed/i.test(ui.get('#app-status').textContent), 'target error retained');
        assert.equal(ui.get(field).value, 'Exact unsaved draft');
        assert.equal(ui.get(`#${source}-view`).hidden, false);
        assert.equal(ui.dom.window.location.href, url); assert.equal(protectedUnload(ui), true);
        assert.equal(ui.get('#request-dialog').open, false);
        if (failure === 'missing') assert.equal(ui.get('#recent-request-list button'), null, '404 forgets only the recent target');
        else {
          ui.setApi(null); ui.get('#recent-request-list button').click();
          await until(() => ui.get('#request-dialog').open, 'successful retry commits');
          assert.equal(ui.get(`#${source}-view`).hidden, true);
          assert.equal(ui.params().get('request'), id); assert.equal(protectedUnload(ui), false);
        }
      }, { staff: { ...actorA, ...profileStaff, authenticationEmail: 'staff@example.org' } }));
  }
  for (const accept of [false, true]) {
    test(`ownership transfer: ${source} Recent Request changed draft second consent ${accept}`, () =>
      fixture('?stage=suggestion&scope=2', async ui => {
        await ui.open(); await ui.closeDetail();
        ui.get(`[data-view="${source}"]`).click(); await settle();
        if (source === 'settings') await until(() => !ui.get('#settings-form').hidden, 'Settings ready');
        const field = source === 'profile' ? '#weekly-email' : '#patron-login-note';
        ui.edit(field, 'First draft'); ui.allowDiscard();
        const url = ui.dom.window.location.href; let complete;
        ui.setApi(({ pathname, parsed }) => pathname.endsWith(`/title-requests/${id}`) && parsed.searchParams.get('scope') === 'all'
          ? new Promise(resolve => { complete = resolve; }) : undefined);
        ui.get('#recent-request-list button').click(); await until(() => complete, 'target pending');
        assert.equal(ui.get(field).value, 'First draft'); assert.equal(ui.get('#request-dialog').open, false);
        ui.edit(field, 'Newer draft'); const initial = ui.confirms.length;
        require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, message => { ui.confirms.push(message); return accept; });
        complete(response(200, ui.readRequest()));
        await until(() => ui.confirms.length === initial + 1, 'fresh consent requested'); await settle();
        assert.equal(ui.get('#request-dialog').open, accept);
        assert.equal(ui.get(`#${source}-view`).hidden, accept);
        if (!accept) {
          assert.equal(ui.get(field).value, 'Newer draft'); assert.equal(ui.dom.window.location.href, url);
          assert.equal(protectedUnload(ui), true);
        } else assert.equal(ui.params().get('request'), id);
      }, { delayedHistoryBack: true, staff: { ...actorA, ...profileStaff, authenticationEmail: 'staff@example.org' } }));
  }
  test(`ownership transfer: ${source} uncertain Sign Out retains exact draft and permits deliberate retry`, () =>
    fixture(source === 'profile' ? '?stage=profile' : '?stage=settings&settingsScope=system', async ui => {
      if (source === 'settings') await until(() => !ui.get('#settings-form').hidden, 'Settings ready');
      const field = source === 'profile' ? '#weekly-email' : '#patron-login-note';
      ui.edit(field, 'Exact Sign Out draft'); ui.allowDiscard();
      const url = ui.dom.window.location.href;
      ui.setApi(({ pathname }) => pathname.endsWith('/sign-out') ? response(503, { message: 'Response lost' }) : undefined);
      ui.get('#sign-out').click();
      await until(() => /not confirmed.*session is still active/.test(ui.get('#app-status').textContent), 'authoritative same-session review');
      assert.equal(ui.get(field).value, 'Exact Sign Out draft'); assert.equal(ui.get(`#${source}-view`).hidden, false);
      assert.equal(ui.get('#workspace').hidden, false); assert.equal(ui.dom.window.location.href, url);
      assert.equal(protectedUnload(ui), true);
      ui.setApi(null); ui.get('#sign-out').click();
      await until(() => ui.get('#workspace').hidden, 'confirmed retry revokes source');
      assert.equal(protectedUnload(ui), false);
      assert.ok(ui.calls.filter(call => call.url.endsWith('/sign-out')).every(call => call.init.signal === undefined));
    }));
}

for (const source of ['profile', 'settings']) {
  for (const review of ['unauthenticated', 'access unavailable', 'malformed', 'unavailable']) {
    test(`ownership transfer: dirty ${source} Sign Out ${review} revokes conservatively`, () =>
      fixture(source === 'profile' ? '?stage=profile' : '?stage=settings&settingsScope=system', async ui => {
        const field = source === 'profile' ? '#weekly-email' : '#patron-login-note';
        ui.edit(field, 'Revoked draft'); ui.allowDiscard();
        ui.setApi(({ pathname }) => {
          if (pathname.endsWith('/sign-out')) return response(503, { message: 'Sign Out response lost' });
          if (!pathname.endsWith('/session')) return;
          if (review === 'unavailable') throw new Error('Session unavailable');
          return response(200, review === 'malformed' ? {} : review === 'unauthenticated'
            ? { authenticated: false, accessAllowed: false }
            : { authenticated: true, accessAllowed: false });
        });
        ui.get('#sign-out').click(); await until(() => ui.get('#workspace').hidden, 'source revoked after session review');
        assert.equal(protectedUnload(ui), false);
        if (source === 'settings') assert.equal(ui.get('#settings-form').hidden, true, 'revoked Settings owner is retired');
        else assert.notEqual(ui.get(field).value, 'Revoked draft', 'revoked Profile owner is retired');
        assert.match(ui.get('#signed-out-message').textContent, review === 'unauthenticated' ? /signed out/
          : review === 'access unavailable' ? /access is not currently available/ : /could not be confirmed/);
      }));
  }
}

for (const view of ['queue', 'additional-copies']) {
  for (const outcome of ['failure then retry', 'changed draft decline', 'changed draft accept']) {
    test(`ownership transfer: stale catalog ${view} ${outcome}`, () =>
      fixture('?stage=settings&settingsScope=system', async ui => {
        let retired = false, available = true, background, complete;
        ui.setApi(({ pathname }) => {
          if (pathname.endsWith('/organizations/sync')) {
            retired = true; return response(200, { code: 'synced', data: { received: 3, changed: 1 } });
          }
          if (pathname.endsWith('/organizations') && retired && !available) return response(503, { message: 'Catalog unavailable' });
          if (pathname.endsWith('/title-requests/queue') && retired && !background) {
            return new Promise(resolve => { background = resolve; });
          }
        });
        ui.get('#btn-sync-organizations').click();
        await until(() => background && !ui.get('#settings-form').hasAttribute('aria-busy'), 'hidden queue awaits its catalog result');
        assert.equal(ui.get('#requests-count').textContent, '');
        assert.equal(ui.get('#library-scope option[value="2"]'), null);
        available = false;
        ui.edit('#patron-login-note', 'Exact catalog draft'); ui.allowDiscard();
        const url = ui.dom.window.location.href, before = ui.calls.length;
        if (outcome !== 'failure then retry') {
          ui.setApi(({ pathname }) => pathname.endsWith('/organizations')
            ? new Promise(resolve => { complete = resolve; }) : undefined);
        } else { background(response(503, { message: 'Background queue unavailable' })); }
        ui.get(`[data-view="${view}"]`).click();
        if (outcome === 'failure then retry') {
          await until(() => /Operational libraries could not be reviewed/.test(ui.get('#app-status').textContent), 'failed catalog review');
          assert.equal(ui.get('#patron-login-note').value, 'Exact catalog draft');
          assert.equal(ui.get('#settings-view').hidden, false); assert.equal(ui.dom.window.location.href, url);
          assert.equal(protectedUnload(ui), true);
          assert.equal(ui.calls.slice(before).filter(call => /\/(title-requests\/queue$|additional-copies\?)/.test(call.url)).length, 0);
          available = true; ui.get(`[data-view="${view}"]`).click();
          await until(() => !ui.get(view === 'queue' ? '#queue-view' : '#additional-copy-view').hidden, 'later catalog success commits');
          assert.equal(protectedUnload(ui), false);
        } else {
          await until(() => complete, 'catalog pending'); ui.edit('#patron-login-note', 'New catalog draft');
          const initial = ui.confirms.length, accept = outcome.endsWith('accept');
          require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, message => { ui.confirms.push(message); return accept; });
          const libraries = [libraryOrganization(2, 'Reviewed library')];
          ui.setOrganizations(libraries);
          complete(response(200, { data: libraries }));
          await until(() => ui.confirms.length === initial + 1, 'catalog requires second consent'); await settle();
          assert.equal(ui.get('#settings-view').hidden, accept);
          if (!accept) {
            assert.equal(ui.get('#patron-login-note').value, 'New catalog draft'); assert.equal(ui.dom.window.location.href, url);
            assert.equal(protectedUnload(ui), true);
          }
          background(response(200, { scope: 'all', items: [], organizations: [libraryOrganization(3, 'Obsolete library')] }));
          await settle();
          for (const selector of ['#library-scope', '#additional-copy-library-scope', '#operations-scope']) {
            assert.equal(ui.get(`${selector} option[value="3"]`), null, 'superseded background response cannot publish choices');
            assert.equal(ui.get(`${selector} option[value="2"]`)?.textContent, accept ? 'Reviewed library' : undefined);
          }
        }
      }));
  }
}

const promotionTomChoices = [
  { searchCode: 'aeb', description: 'eAudiobook' },
  { searchCode: 'bks', description: 'Book' },
  { searchCode: 'ebk', description: 'eBook' }
];

function tomSettingsSnapshot(scope, suggestionLimitMessage) {
  return { ...settingsSnapshot(scope), systemValues: { workflow: {
    excludedPromotionToms: ['aeb', 'ebk'], suggestionLimitMessage
  } } };
}

function assertPromotionTomChoices(ui, scope, available = true) {
  const editor = ui.get('#excluded-promotion-toms');
  const search = ui.get('#promotion-toms-search');
  const options = ui.get('#promotion-tom-options');
  const chips = [...ui.get('#promotion-toms-chips').children];
  assert.deepEqual(chips.map(chip => chip.firstElementChild.textContent), available
    ? ['eAudiobook', 'eBook']
    : ['aeb (saved code, description unavailable)', 'ebk (saved code, description unavailable)']);
  assert.deepEqual(chips.map(chip => chip.dataset.tomCode), ['aeb', 'ebk']);
  assert.equal(editor.disabled, scope !== 'system' || !available);
  assert.equal(editor.hidden, scope !== 'system');
  assert.equal(options.hidden, true);
  assert.equal(options.children.length, 0);
  if (scope === 'system' && available) {
    search.click();
    assert.equal(options.hidden, false);
    assert.deepEqual([...options.children].map(option => [
      option.dataset.tomCode, option.firstElementChild.textContent, option.getAttribute('aria-selected')
    ]), [['aeb', 'eAudiobook (aeb)', 'true'], ['bks', 'Book (bks)', 'false'], ['ebk', 'eBook (ebk)', 'true']]);
    search.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(options.hidden, true);
  } else {
    search.click();
    assert.equal(options.hidden, true);
    assert.ok(chips.every(chip => chip.querySelector('button').disabled));
    if (scope !== 'system') assert.match(ui.get('#promotion-toms-summary').textContent, /System level.*2 selected/);
  }
  assert.equal(ui.get('#promotion-toms-status').textContent,
    available ? '' : 'Polaris TOM choices are unavailable. Reload settings to retry.');
  assert.equal(ui.get('#settings-save').disabled, true);
  assert.equal(protectedUnload(ui), false);
}

for (const scope of ['system', '2']) {
  test(`TOM settings load once for the direct Workflow route in scope ${scope}`, () =>
    fixture(`?stage=settings&settingsScope=${scope}#settings-workflow`, async ui => {
      assert.equal(ui.get('#settings-view').hidden, false);
      assert.equal(ui.get('#settings-workflow').hidden, false);
      assert.equal(ui.get('#settings-scope').value, scope);
      for (const endpoint of ['settings', 'polaris/promotion-toms']) {
        assert.deepEqual(ui.calls.filter(call => call.url.startsWith(`/api/asap/staff/${endpoint}?`))
          .map(call => call.url), [`/api/asap/staff/${endpoint}?orgId=${scope}`]);
      }
      assertPromotionTomChoices(ui, scope);
    }, { api: ({ pathname, parsed }) => {
      if (pathname.endsWith('/settings')) return response(200, { data: tomSettingsSnapshot(parsed.searchParams.get('orgId')) });
      if (pathname.endsWith('/promotion-toms')) return response(200, { data: promotionTomChoices });
    } }));
}

test('TOM settings handle optional lookup failure on scope changes, reload and unrelated save', async () => {
  let available = true;
  let suggestionLimitMessage = 'Saved limit message';
  const tomScopes = [], settingsScopes = [], posts = [];
  await fixture('?stage=suggestion', async ui => {
    ui.get('[data-view="settings"]').click();
    await until(() => !ui.get('#settings-view').hidden, 'entered Settings from Requests');
    ui.get('#settings-nav-workflow').click();
    assertPromotionTomChoices(ui, 'system');

    available = false;
    for (const scope of ['2', 'system']) {
      ui.get('#settings-scope').value = scope;
      ui.get('#settings-scope').dispatchEvent(new ui.dom.window.Event('change'));
      await until(() => ui.params().get('settingsScope') === scope, `accepted scope ${scope}`);
      assertPromotionTomChoices(ui, scope, false);
    }
    const reload = async () => {
      const count = tomScopes.length;
      ui.get('#settings-refresh').click();
      await until(() => tomScopes.length > count && !ui.get('#settings-refresh').disabled, 'explicit reload settled');
    };
    await reload();
    assertPromotionTomChoices(ui, 'system', false);

    ui.edit('#suggestion-limit-message', 'Updated limit message');
    ui.get('#settings-save').click();
    await until(() => ui.get('#settings-message').textContent === 'Settings saved.', 'unrelated workflow save and reload succeeded');
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].workflow, { suggestionLimitMessage: 'Updated limit message' });
    assert.equal(ui.get('#suggestion-limit-message').value, 'Updated limit message');
    assertPromotionTomChoices(ui, 'system', false);

    available = true;
    await reload();
    assertPromotionTomChoices(ui, 'system');
    assert.deepEqual(tomScopes, ['system', '2', 'system', 'system', 'system', 'system']);
    assert.deepEqual(settingsScopes, tomScopes, 'each Settings read retrieves TOM choices exactly once');
  }, { api: ({ pathname, init, parsed }) => {
    const scope = parsed.searchParams.get('orgId');
    if (pathname.endsWith('/promotion-toms')) {
      tomScopes.push(scope);
      return available ? response(200, promotionTomChoices) : response(503, { message: 'Polaris unavailable' });
    }
    if (pathname.endsWith('/settings')) {
      if (init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        suggestionLimitMessage = body.workflow.suggestionLimitMessage;
        return response(200, { code: 'saved', data: { orgId: 'system', version: 'settings-v2' } });
      }
      settingsScopes.push(scope);
      return response(200, tomSettingsSnapshot(scope, suggestionLimitMessage));
    }
  } });
});

test('TOM settings cancel superseded choices and respect a lost staff session', () =>
  fixture('?stage=settings&settingsScope=system#settings-workflow', async ui => {
    let complete, signal;
    ui.setApi(({ pathname, parsed, init }) => {
      if (pathname.endsWith('/settings')) return response(200, tomSettingsSnapshot(parsed.searchParams.get('orgId')));
      if (pathname.endsWith('/promotion-toms')) {
        if (parsed.searchParams.get('orgId') === '2') {
          signal = init.signal;
          return new Promise(resolve => { complete = resolve; });
        }
        return response(200, { data: promotionTomChoices });
      }
    });
    const switchScope = scope => {
      ui.get('#settings-scope').value = scope;
      ui.get('#settings-scope').dispatchEvent(new ui.dom.window.Event('change'));
    };
    switchScope('2');
    await until(() => complete, 'library TOM lookup pending');
    assert.equal(ui.params().get('settingsScope'), 'system');
    switchScope('3');
    await until(() => ui.params().get('settingsScope') === '3', 'newer library scope accepted');
    assert.equal(signal.aborted, true);
    complete(response(200, { data: [{ searchCode: 'bks', description: 'Superseded book label' }] }));
    await settle();
    assert.equal(ui.params().get('settingsScope'), '3');
    assertPromotionTomChoices(ui, '3');

    ui.setApi(({ pathname }) => pathname.endsWith('/promotion-toms')
      ? response(401, { code: 'staff_session_invalid' }) : undefined);
    switchScope('system');
    await until(() => ui.get('#workspace').hidden, 'unauthorized TOM response revoked the staff workspace');
    assert.equal(ui.get('#settings-form').hidden, true);
  }));

test('ownership transfer: committed Settings scope refreshes the active Staff roster', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    let complete;
    ui.setApi(({ pathname, parsed }) => {
      if (pathname.endsWith('/users')) return response(200, { data: { canAssignSuperAdmin: true, users: [{
        id: '21', version: 'staff-v1', userPrincipalName: 'staff@example.org', notificationEmail: null, role: 'staff', organizationId: 2, active: true,
        displayName: parsed.searchParams.get('orgId') === '2' ? 'Library staff' : 'System staff' }] } });
      if (pathname.endsWith('/audit')) return response(200, { data: [] });
      if (pathname.endsWith('/settings') && parsed.searchParams.get('orgId') === '2') return new Promise(resolve => { complete = resolve; });
    });
    ui.get('[data-settings-panel="staff"]').click(); await until(() => ui.get('[aria-label="Display name for System staff"]'), 'source roster ready');
    ui.edit('[aria-label="Display name for System staff"]', 'Exact roster draft'); ui.allowDiscard();
    const url = ui.dom.window.location.href;
    ui.get('#settings-scope').value = '2'; ui.get('#settings-scope').dispatchEvent(new ui.dom.window.Event('change'));
    await until(() => complete, 'scope target pending');
    assert.equal(ui.get('[aria-label="Display name for System staff"]').value, 'Exact roster draft');
    assert.equal(ui.dom.window.location.href, url); assert.equal(protectedUnload(ui), true);
    complete(response(200, { ...settingsSnapshot('2', defaultOrganizations), version: 'target-v1' }));
    await until(() => ui.get('[aria-label="Display name for Library staff"]'), 'committed scope automatically reviews its active roster');
    assert.equal(ui.params().get('settingsScope'), '2'); assert.equal(protectedUnload(ui), false);
    assert.ok(ui.calls.some(call => call.url.includes('/users?orgId=2')));
    assert.equal(ui.calls.some(call => new URL(call.url, 'https://localhost').pathname.endsWith('/audit')), false, 'Staff roster does not load embedded audit history');
  }));

for (const failure of ['failed load', 'changed draft']) {
  test(`ownership transfer: Settings scope ${failure} retains source until commit`, () =>
    fixture('?stage=settings&settingsScope=system', async ui => {
      ui.edit('#patron-login-note', 'Scope source draft'); ui.allowDiscard();
      const url = ui.dom.window.location.href; let complete;
      ui.setApi(({ pathname, parsed }) => pathname.endsWith('/settings') && parsed.searchParams.get('orgId') === '2'
        ? new Promise(resolve => { complete = resolve; }) : undefined);
      ui.get('#settings-scope').value = '2'; ui.get('#settings-scope').dispatchEvent(new ui.dom.window.Event('change'));
      await until(() => complete, 'scope target pending');
      assert.equal(ui.get('#settings-form').hidden, false); assert.equal(ui.get('#patron-login-note').value, 'Scope source draft');
      assert.equal(ui.get('#settings-scope').value, 'system');
      assert.equal(ui.get('#settings-save-scope').textContent, 'System level');
      assert.equal(ui.get('.settings-save-bar').hidden, false);
      if (failure === 'failed load') complete(response(500, { message: 'Scope unavailable' }));
      else {
        ui.edit('#patron-login-note', 'New scope draft'); require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, () => false);
        complete(response(200, { ...settingsSnapshot('2', defaultOrganizations), version: 'target-v1' }));
      }
      await settle();
      assert.equal(ui.get('#patron-login-note').value, failure === 'failed load' ? 'Scope source draft' : 'New scope draft');
      assert.equal(ui.get('#settings-scope').value, 'system'); assert.equal(ui.dom.window.location.href, url);
      assert.equal(ui.get('#settings-save-scope').textContent, 'System level');
      assert.equal(protectedUnload(ui), true);
    }));
}

test('authoritative projections: email readiness refresh survives failed Settings review', () =>
  fixture('?stage=settings&settingsScope=system', async ui => {
    let committed = false, readinessReads = 0;
    ui.setApi(({ pathname, init }) => {
      if (pathname.endsWith('/settings') && init.method === 'POST') {
        committed = true;
        return response(200, { code: 'saved', data: { orgId: 'system', version: 'v2' } });
      }
      if (pathname.endsWith('/settings') && committed) return response(503, { message: 'Settings review unavailable' });
      if (pathname.endsWith('/email-readiness')) {
        readinessReads++;
        return response(200, { state: committed ? 'ready' : 'not_configured' });
      }
    });
    ui.get('#settings-refresh').click(); await settle();
    await until(() => !ui.get('#email-readiness-warning').hidden, 'cached email warning');
    const before = readinessReads;
    ui.edit('#patron-login-note', 'Commit email configuration');
    ui.get('#settings-form').dispatchEvent(new ui.dom.window.Event('submit', { cancelable: true }));
    await until(() => /could not be refreshed/.test(ui.get('#settings-message').textContent), 'confirmed configuration with failed review');
    await until(() => readinessReads > before && ui.get('#email-readiness-warning').hidden, 'Shell reviews readiness despite failed Settings reload');
  }));

for (const copy of [false, true]) {
  for (const change of ['draft', 'scope', 'session', 'command', 'duplicate']) {
    test(`pending confirmation ${copy ? 'Copy' : 'Title'} rejects stale ${change}`, () =>
      fixture(copy ? '?stage=additional_copies&scope=2&request=71' : `?stage=suggestion&scope=2&request=${id}`, async ui => {
        require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, () => null);
        const label = copy ? 'Close task' : 'Close silently';
        let form;
        if (copy && change === 'draft') form = await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
        actionButton(label).click();
        await until(() => copy ? ui.get('#confirmation-dialog')?.open : ui.get('.action-choice'), 'decision displayed');
        const decision = copy ? ui.get('#confirmation-dialog') : ui.get('.action-choice');
        if (change === 'draft') {
          if (copy) form.querySelector('select').value = '21';
          else ui.edit('.edit-form input', 'Programmatic newer draft');
        }
        if (change === 'scope') {
          const scope = ui.get(copy ? '#additional-copy-library-scope' : '#library-scope');
          scope.value = '3'; scope.dispatchEvent(new ui.dom.window.Event('change'));
          await settle();
        }
        if (change === 'session') {
          ui.setApi(({ pathname }) => pathname.endsWith(copy ? '/additional-copies' : '/title-requests/queue')
            ? response(401, { code: 'staff_session_invalid' }) : undefined);
          ui.get(copy ? '#refresh-additional-copies' : '#refresh-queue').click();
          await until(() => ui.get('#workspace').hidden, 'session invalidated');
        }
        if (change === 'command') {
          if (!copy) {
            decision.querySelector('.form-actions button:last-child').click(); await settle();
            actionButton('Claim').click();
            await until(() => ui.get('.action-choice #request-action-confirmation-title')?.textContent === 'Claim request',
              'claim review replaces a canceled action');
            ui.get('.action-choice button:last-child').click(); await settle();
          } else { actionButton('Claim').click(); await settle(); }
        }
        if (change === 'duplicate') { actionButton(label).click(); await settle(); }
        if (copy ? decision.open : decision.isConnected) {
          decision.querySelector(copy ? '.primary-button, .danger-button' : 'button[type="submit"]')?.click();
        }
        await settle();
        const closes = requestMutations(ui).filter(call => copy ? call.url.endsWith('/close') : JSON.parse(call.init.body || '{}').action === 'silentClose');
        assert.equal(closes.length, change === 'duplicate' ? 1 : 0);
        if (!copy && change === 'draft' && decision.isConnected) {
          assert.equal(ui.get('.edit-form input').value, 'Programmatic newer draft', 'the pending Title editor draft is preserved');
          decision.querySelector('.form-actions button:last-child').click();
          await settle();
        }
        assert.equal(copy ? decision.open : decision.isConnected, false);
      }, { copyRequest: {} }));
  }
}

for (const owner of ['Title', 'Copy', 'Settings', 'Suggestion']) {
  test(`pending departure rejects an event-free newer ${owner} draft`, () => {
    const route = owner === 'Copy' ? '?stage=additional_copies&scope=2&request=71'
      : owner === 'Settings' ? '?stage=settings&settingsScope=system#settings-patron'
        : `?stage=suggestion&scope=2${owner === 'Title' ? `&request=${id}` : ''}`;
    return fixture(route, async ui => {
      require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, () => null);
      let field = '.edit-form input', close = '#close-request', container = '#request-dialog';
      if (owner === 'Copy') {
        ui.setApi(({ pathname }) => pathname.endsWith('/assignment-candidates') ? response(200, {
          candidates: ['20', '21', '22'].map(id => ({ id, displayName: `Staff ${id}` })) }) : undefined);
        await openInlineDraft(ui, 'Assign', copyAssignmentLabel);
        field = `select[aria-label="${copyAssignmentLabel}"]`;
      } else if (owner === 'Settings') {
        field = '#patron-login-note'; close = '[data-view="queue"]'; container = '#settings-view';
      } else if (owner === 'Suggestion') {
        ui.get('#new-suggestion').click();
        await until(() => ui.get('#staff-suggestion-dialog').open, 'suggestion opened');
        field = '[aria-label="Patron barcode or name"]'; close = '#close-staff-suggestion'; container = '#staff-suggestion-dialog';
      }
      ui.edit(field, owner === 'Copy' ? '21' : 'Draft before departure');
      const accepted = ui.dom.window.location.href;
      ui.get(close).click();
      await until(() => ui.get('#confirmation-dialog')?.open, 'departure decision displayed');
      const newer = owner === 'Copy' ? '22' : 'Newer draft without an event';
      ui.get(field).value = newer;
      ui.get('#confirmation-dialog .danger-button').click();
      await settle();
      assert.equal(ui.get(field).value, newer);
      assert.equal(ui.dom.window.location.href, accepted);
      assert.equal(owner === 'Settings' ? !ui.get(container).hidden : ui.get(container).open, true);
      assert.equal(requestMutations(ui).length, 0);
      assert.equal(protectedUnload(ui), true);
    }, { copyRequest: {} });
  });
}

test('inherited reset combines discard and reset and rejects a newer Settings draft', () =>
  fixture('?stage=settings&settingsScope=2', async ui => {
    require('./helpers/confirmation.cjs').answerConfirmations(ui.dom.window, () => null);

    ui.edit('#patron-login-note', 'Draft before reset');
    ui.get('#settings-reset-trigger').click();
    ui.get('#settings-reset').click();
    await until(() => ui.get('#confirmation-dialog')?.open, 'combined reset displayed');
    const decision = ui.get('#confirmation-dialog');
    assert.match(decision.textContent, /Discard unsaved settings changes and reset/);
    assert.match(decision.textContent, /Library-owned custom fields, formats, rejection templates, auto-claim rules and their history are preserved/);
    ui.get('#patron-login-note').value = 'Newer reset draft';
    decision.querySelector('.danger-button').click(); await settle();
    assert.equal(ui.calls.filter(call => call.url.includes('/settings/reset')).length, 0);
    assert.equal(ui.get('#patron-login-note').value, 'Newer reset draft');
  }));

(async () => {
  const identitySource = fs.readFileSync(path.join(frontend, 'staff/js/session-identity.js'), 'utf8');
  ({ actorKey } = await import(`data:text/javascript;base64,${Buffer.from(identitySource).toString('base64')}`));
  let failed = 0;
  const selected = cases.filter(item => !process.argv[2] || item.name.includes(process.argv[2]));
  assert.ok(selected.length, 'the requested journey filter must discover tests');
  for (const item of selected) {
    try { await item.body(); console.log(`PASS ${item.name}`); }
    catch (error) { failed += 1; console.error(`FAIL ${item.name}: ${error.stack}`); }
  }
  assert.equal(failed, 0, `${failed}/${selected.length} navigation/draft journeys failed`);
  console.log(`${selected.length} staff navigation/draft journeys passed.`);
})().catch(error => { console.error(error); process.exitCode = 1; });
