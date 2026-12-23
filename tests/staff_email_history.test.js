const assert = require('node:assert/strict');
const { fixture, emailHistoryPage, organizationCatalog, queuePage } = require('./helpers/staff-controller.cjs');
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const staff = () => ({ id: '7', tenantId: 'tenant', authenticationEmail: 'admin@example.org', role: 'super_admin', organizationId: 1, version: 'v1' });
const libraries = [{ id: 2, name: 'Library Two' }, { id: 3, name: 'Library Three' }];
const row = id => ({ id, organizationId: 2, status: 'failed', deliveryClass: 'business_event',
  lastErrorCode: 'mail_not_configured',
  createdUtc: '2026-11-01T06:30:00.1234567Z', canRetry: true, version: 'AAAAAAAAAAE=' });
const page = (url, items, extra = {}) => emailHistoryPage({ items, libraries, ...extra }, url);
const message = (operation, preview) => ({ operation, preview, subject: 'Recorded', fromAddress: 'sender@example.org',
  fromName: null, providerMessageId: null, lastAttemptUtc: null, nextAttemptUtc: null, suppressedUtc: null,
  deliveredUtc: null, incompleteHistory: true });
const pageOf25 = url => page(url, Array.from({ length: 25 }, (_, i) =>
  row(String(25 * Number(new URL(url, 'https://localhost').searchParams.get('page')) + 24 - i))), { count: 60 });

(async () => {
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory } = await load('email-history');
    const { createRouter } = await load('router');
    const router = createRouter();
    dom.window.history.replaceState({ asapStaff: { session: 'session', index: 2 } }, '');
    router.start(() => {});
    const identity = createSessionIdentity(), owner = identity.accept(staff()), requests = [], retries = [];
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity, currentEntry: router.currentEntry,
      onRetry: item => retries.push([item.id, item.version]),
      onOpenRequest: () => history.deactivate(),
      request: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })) });
    history.setStaff(owner); history.activate();
    const search = value => {
      get('#email-search').value = value;
      get('#email-search').dispatchEvent(new dom.window.Event('input'));
      return history.refresh();
    };
    const first = search('earlier@example.org'), second = search('later@example.org');
    assert.ok(requests[0].options.signal.aborted);
    assert.equal(requests[1].options.method, 'POST');
    assert.match(requests[1].url, /^\/api\/asap\/staff\/email-operations\/search\?/);
    assert.doesNotMatch(requests[1].url, /earlier|later|search=/);
    assert.deepEqual(requests[1].options.body, { search: 'later@example.org' });
    assert.doesNotMatch(JSON.stringify(history.route()), /earlier|later/);
    const current = { ...row('9007199254740995'), intendedRecipient: 'later@example.org', recipientRestricted: false, attemptCount: 1,
      scopeName: 'Library Two', notificationLabel: 'Patron confirmation', requestId: '9007199254740999' };
    const old = { ...current, id: '9007199254740993', intendedRecipient: 'earlier@example.org', version: 'AAAAAAAAAAI=' };
    requests[1].resolve(page(requests[1].url, [current])); assert.equal(await second, true);
    get('#email-operations-table [data-email-reference]').click();
    const detail = requests[2];
    assert.match(detail.url, /9007199254740995\/detail\?scope=all$/);
    assert.equal(get('#email-detail').open, true);
    get('#email-detail-close').click();
    assert.equal(detail.options.signal.aborted, true);
    assert.equal(dom.window.document.activeElement, get('#email-operations-table [data-email-reference]'));
    const third = search('earlier@example.org');
    requests[3].resolve(page(requests[3].url, [old])); await third;
    get('#email-operations-table [data-email-reference]').click();
    requests[4].resolve(message(current, 'Wrong message'));
    detail.resolve(message(current, 'Late message'));
    requests[0].resolve(page(requests[0].url, [{ ...old, id: '37', version: 'AAAAAAAAAAM=' }])); await first; await settle();
    assert.match(get('#email-detail').textContent, /unavailable|unreadable/i);
    assert.doesNotMatch(get('#email-detail').textContent, /Wrong message|Late message|later@example/);
    get('#email-detail-close').click();
    get('#email-operations-table [data-email-retry-id]').click();
    assert.deepEqual(retries, [[old.id, old.version]]);
    get('#email-operations-table [data-email-reference]').click();
    requests[5].resolve(message(old, 'Stored body')); await settle();
    assert.equal(get('#email-detail-content a').textContent, 'Open request #9007199254740999');
    assert.match(get('#email-detail-content').textContent, /Stored body/);
    get('#email-detail-close').click();
    get('#email-operations-table [data-email-reference]').click();
    requests[6].resolve(message({ ...old, version: 'AAAAAAAAAAM=', canRetry: false }, 'New version')); await settle();
    assert.equal(get('#email-detail').open, false);
    assert.equal(get('#email-operations-table [data-email-retry-id]'), null, 'A newer detail retires stale retry authority');
    assert.doesNotMatch(get('#email-detail-content').textContent, /Stored body|New version/);
    const recent = search('later@example.org');
    requests[7].resolve(page(requests[7].url, [current])); await recent;
    get('#email-operations-table [data-email-reference]').click();
    requests[8].resolve(message(current, 'Recorded')); await settle();
    get('#email-detail-content a').click(); await settle();
    history.activate(); history.setRoute(history.route(), { restore: true });
    assert.equal(get('#email-search').value, 'later@example.org');
    get('#email-search').value = 'edited@example.org';
    get('#email-search').dispatchEvent(new dom.window.Event('input'));
    history.deactivate(); history.activate(); history.setRoute(history.route(), { restore: true });
    assert.equal(get('#email-search').value, 'edited@example.org', 'Forward and Back cannot resurrect the previous private search');
    dom.window.history.replaceState({ asapStaff: { session: 'other', index: 2 } }, '');
    history.setRoute(history.route(), { restore: true });
    assert.equal(get('#email-search').value, '', 'Other history entries never acquire the private search');
    history.dispose(); router.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createRouter } = await load('router');
    const { createNavigationController } = await load('navigation');
    const { createOperationsController } = await load('operations-controller');
    const identity = createSessionIdentity(), router = createRouter(), reads = [], writes = [];
    const detailReads = [];
    let heldList;
    const admin = { ...staff(), role: 'admin', organizationId: 2 };
    const first = 'alpha@example.org', second = 'beta@example.org';
    const rows = [first, second].map((intendedRecipient, index) => ({
      ...row(index ? '29' : '31'), version: index ? 'AAAAAAAAAAI=' : 'AAAAAAAAAAE=',
      scopeName: 'Library Two', intendedRecipient, recipientRestricted: false, requestId: '11',
      notificationLabel: 'Patron confirmation', attemptCount: 1, deliveryMode: 'unknown',
      typeLabel: 'Business event', detailLabel: 'Email transport not configured',
      detailLabels: ['Email transport not configured'], organizationVersion: 'AAAAAAAAAAM=',
      recipientAddressKind: null, suppressionReason: null, sentUtc: null
    }));
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      currentEntry: router.currentEntry, onRouteChange: router.pushOperationsRoute,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
      request: async (path, init = {}) => {
        const url = new URL(path, dom.window.location.origin);
        const search = init.method === 'POST' && path.startsWith('/api/asap/staff/email-operations/search?');
        if (search || (init.method || 'GET') === 'GET' && url.pathname === '/api/asap/staff/email-operations') {
          const scope = url.searchParams.get('scope'), term = search ? init.body.search : '';
          const reference = url.searchParams.get('reference');
          reads.push({ scope, term });
          const actor = identity.actor();
          if (heldList && term === heldList.term) {
            heldList.signal = init.signal;
            await heldList.promise;
          }
          return page(path, rows.filter(item => (scope === 'all' || item.organizationId === Number(scope)) &&
            (!reference || item.id === reference) &&
            (!term || [item.id, item.intendedRecipient].includes(term))), {
            libraries: libraries.filter(item => actor.role === 'super_admin' || item.id === actor.organizationId)
          });
        }
        if (init.method === 'POST' && url.pathname.endsWith('/retry')) {
          init.beforeDispatch();
          writes.push([path, init.body]);
          throw Object.assign(new Error('Already changed'), { status: 409, response: { code: 'stale_version', data: null } });
        }
        if (init.method && init.method !== 'GET') { writes.push(path); throw new Error('Unexpected mutation'); }
        if (url.pathname.endsWith('/detail')) {
          detailReads.push(path);
          const id = url.pathname.split('/').at(-2);
          return message(rows.find(item => item.id === id), `Retained ${id}`);
        }
        if (url.pathname.endsWith('/workflow/queues')) return queuePage(path);
        if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog(libraries) };
        if (url.pathname.endsWith('/test-context')) return { code: 'ok', data: {
          organizationId: Number(url.searchParams.get('organizationId')), scopeName: 'Saved context',
          deliveryMode: 'postmark', state: 'ready', configurationVersion: 'A'.repeat(64) } };
        throw new Error('Unexpected request');
      } });
    let preparing, detail;
    const presented = [];
    const navigation = createNavigationController({ router, sessionIdentity: identity,
      getFeatures: () => [{ key: 'operations', inspectDeparture: controller.inspectDeparture }],
      announce() {}, present() {}, closeTransient() {}, onContextChanged() {}, onInvalidate: controller.invalidate,
      views: { profile: {}, queue: {
        prepareDetail(id) { preparing.resolve(id); return detail.promise; },
        prepare: async () => ({ scope: '2', isCurrent: () => true, accept() {} }),
        presentDetail: target => presented.push(target.request.id)
      }, operations: {
        activate: () => controller.activate(router.requested().stage === 'operations' ? router.requested().operations : undefined),
        deactivate: controller.deactivate, currentRoute: controller.currentRoute,
        refresh: controller.refresh, refreshOnEntry: controller.refreshOnEntry
      } }
    });
    const { history } = dom.window, input = get('#email-search');
    history.replaceState(null, '', '/staff/?stage=operations&opSection=email&emailScope=2');
    let traversed;
    const activate = async () => assert.equal(await navigation.navigateFromUrl(), true);
    router.start(() => traversed(navigation.navigateFromUrl()));
    controller.setStaff(identity.accept(admin)); await activate();
    const traverse = delta => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Operations history traversal did not occur')), 3000);
      traversed = activation => { clearTimeout(timeout); resolve(activation); };
      history.go(delta);
    });
    const visit = async delta => {
      assert.equal(await traverse(delta), true);
      assert.doesNotMatch(JSON.stringify([dom.window.location.href, history.state, dom.window.sessionStorage,
        dom.window.localStorage, controller.currentRoute()]), /alpha|beta|emailSearch/);
      return [input.value, reads.at(-1).term,
        [...get('#email-operations-table').querySelectorAll('[data-email-retry-id]')].map(button => button.dataset.emailRetryId)];
    };
    const type = value => {
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input'));
    };
    const workflow = () => get('#operations-workflow-tab').click();
    const email = () => get('#operations-email-tab').click();
    const waitForReturn = () => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Rejected traversal did not return to Email')), 3000);
      dom.window.addEventListener('popstate', () => { clearTimeout(timeout); resolve(); }, { once: true });
    });

    // The browser moves before the title read settles. A replacement belongs
    // to the mounted Email entry. A new tab push supersedes the traversal.
    for (const outcome of ['rejected', 'back', 'workflow']) {
      type(first); await controller.refresh();
      router.pushRequest('11', 'suggestion', { scope: '2' }); router.remember();
      assert.deepEqual(await visit(-1), [first, first, ['31']]);
      preparing = Promise.withResolvers(); detail = Promise.withResolvers();
      const forward = traverse(1);
      assert.equal(await Promise.race([preparing.promise, forward]), '11');
      const waiting = dom.window.location.href, marker = history.state.asapStaff;
      assert.ok(marker.detailOrigin);
      type(second);
      const sort = get('#email-sort');
      sort.value = 'oldest'; sort.dispatchEvent(new dom.window.Event('change')); await settle();
      assert.equal(get('[data-email-reference]').dataset.emailReference, '29');
      assert.equal(dom.window.location.href, waiting);
      assert.deepEqual(history.state.asapStaff, marker);
      assert.doesNotMatch(JSON.stringify([router.snapshot(), history.state, dom.window.sessionStorage,
        dom.window.localStorage]), /alpha|beta|emailSearch/);
      const restored = outcome === 'rejected' ? waitForReturn() : null;
      if (outcome === 'back') assert.deepEqual(await visit(-1), [second, second, ['29']]);
      if (outcome === 'workflow') workflow();
      detail.resolve(outcome === 'rejected' ? null : {
        request: { id: '11', status: 'suggestion', libraryOrgId: 2 }, isCurrent: () => true
      });
      assert.equal(await forward, false);
      await restored;
      assert.equal(router.busy(), false);
      assert.deepEqual(presented, [], 'A superseded or rejected request cannot open');
      if (outcome === 'workflow') {
        assert.equal(router.requested().operations.section, 'workflow');
        assert.deepEqual(await visit(-2), [second, second, ['29']]);
      }
      assert.equal(router.requested().operations.section, 'email');
      assert.equal(router.requested().operations.email.sort, 'oldest');
      assert.equal(router.snapshot().href, dom.window.location.href);
      assert.equal(input.value, second);
      assert.deepEqual(reads.at(-1), { scope: '2', term: second });
      assert.equal(get('[data-email-reference]').dataset.emailReference, '29');
      sort.value = 'newest'; sort.dispatchEvent(new dom.window.Event('change')); await settle();
    }

    // Back can displace the mounted Email entry when a section push wins.
    // Exercise both completion orders and an older search arriving after an edit.
    const submit = async term => {
      type(term);
      get('#email-filters').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await settle();
    };
    const table = get('#email-operations-table');
    const assertLoading = () => {
      assert.equal(table.getAttribute('aria-busy'), 'true');
      assert.match(get('#email-history-status').textContent, /Loading email history/);
      assert.equal(get('#email-count').textContent, '');
      assert.equal(table.querySelector('[data-email-reference], [data-email-retry-id]'), null);
    };
    const title = { request: { id: '11', status: 'suggestion', libraryOrgId: 2 }, isCurrent: () => true };
    const fromActivity = async () => {
      router.pushRequest('11', 'suggestion', { scope: '2' }); router.remember();
      detail = Promise.withResolvers(); detail.resolve(title);
      await activate();
      assert.equal(navigation.context().activeView, 'queue');
      assert.ok(await navigation.switchView('operations'));
      assert.ok(await controller.openEmailReference({ operationReference: '31', operationsScope: '2' }));
      get('#email-reference-clear').click(); await settle();
    };
    for (const { term, viaWorkflow, pending, replacement, ids } of [
      { term: '31', ids: ['31'] },
      { term: second, viaWorkflow: true, ids: ['29'] },
      { term: first, pending: true, ids: ['31'] },
      { term: '29', viaWorkflow: true, pending: true, ids: ['29'] },
      { term: first, viaWorkflow: true, pending: true, replacement: '29', ids: ['29'] },
      { term: '29', pending: true, replacement: '', ids: ['31', '29'] },
      { term: '31', viaWorkflow: true, replacement: 'missing@example.org', ids: [] }
    ]) {
      await fromActivity();
      const priorRetry = get('[data-email-retry-id="31"]'), priorLink = get('[data-email-reference="31"]');
      heldList = pending ? { ...Promise.withResolvers(), term } : null;
      await submit(term);
      if (pending) assertLoading();
      const opened = presented.length;
      preparing = Promise.withResolvers(); detail = Promise.withResolvers();
      const back = traverse(-1);
      assert.equal(await Promise.race([preparing.promise, back]), '11');
      assert.equal(router.requested().requestId, '11');
      if (replacement !== undefined) await submit(replacement);
      const current = replacement ?? term;
      const readCount = reads.length;
      if (viaWorkflow) workflow();
      email();
      assert.equal(input.value, current);
      assert.equal(router.requested().operations.section, 'email');
      if (pending) {
        assert.equal(heldList.signal.aborted, replacement !== undefined);
        if (replacement === undefined) assertLoading();
        if (viaWorkflow) { heldList.resolve(); await settle(); }
      }
      detail.resolve(title);
      assert.equal(await back, false);
      heldList?.resolve(); await settle();
      heldList = null;
      assert.equal(presented.length, opened);
      assert.equal(navigation.context().activeView, 'operations');
      assert.equal(router.snapshot().href, dom.window.location.href);
      assert.equal(reads.length, readCount);
      assert.deepEqual(reads.at(-1), { scope: '2', term: current });
      assert.equal(input.value, current);
      assert.equal(table.hasAttribute('aria-busy'), false);
      assert.equal(get('#email-history-status').textContent, '');
      assert.equal(get('#email-count').textContent, `${ids.length} matching ${ids.length === 1 ? 'operation' : 'operations'}`);
      assert.deepEqual([...table.querySelectorAll('[data-email-reference]')].map(node => node.dataset.emailReference), ids);
      assert.deepEqual([...table.querySelectorAll('[data-email-retry-id]:enabled')].map(node => node.dataset.emailRetryId), ids);
      assert.doesNotMatch(JSON.stringify([router.snapshot(), history.state, controller.currentRoute(),
        dom.window.sessionStorage, dom.window.localStorage]), /alpha|beta|missing@example|emailSearch/);
      priorRetry.click(); priorLink.click(); await settle();
      assert.deepEqual(writes, []); assert.deepEqual(detailReads, []);
      if (!ids.length) continue;
      const id = ids[0], link = get('[data-email-reference]');
      link.click(); await settle();
      assert.deepEqual(detailReads.splice(0), [`/api/asap/staff/email-operations/${id}/detail?scope=2`]);
      assert.equal(get('#email-detail').open, true);
      assert.match(get('#email-detail-content').textContent, new RegExp(`Retained ${id}`));
      get('#email-detail-close').click();
      assert.equal(dom.window.document.activeElement, link);
      get('[data-email-retry-id]').click(); await settle();
      assert.deepEqual(writes.splice(0), [[`/api/asap/staff/email-operations/${id}/retry`,
        { version: id === '31' ? 'AAAAAAAAAAE=' : 'AAAAAAAAAAI=' }]]);
    }
    // Refreshing the active main view makes no push. It must not bind later
    // edits to the request at the browser's provisional position.
    await fromActivity();
    await submit('31');
    preparing = Promise.withResolvers(); detail = Promise.withResolvers();
    const pendingBack = traverse(-1);
    assert.equal(await Promise.race([preparing.promise, pendingBack]), '11');
    assert.ok(await navigation.switchView('operations'));
    const returned = waitForReturn();
    detail.resolve(title);
    assert.equal(await pendingBack, false);
    await returned;
    assert.equal(input.value, '31');
    await submit('29');
    assert.equal(await traverse(-1), true);
    assert.deepEqual(await visit(1), ['29', '29', ['29']]);
    assert.deepEqual(writes, []);

    type('31'); await controller.refresh();
    workflow();
    const fromWorkflow = await visit(-1);
    type(first); await controller.refresh();
    const stale = get('[data-email-retry-id="31"]');
    workflow(); email();
    type(second); await controller.refresh();
    const older = await visit(-2);
    const newer = await visit(2);
    stale.click();
    get('#email-clear').click(); await settle();
    const earlierAfterClear = await visit(-2);
    const cleared = await visit(2);
    type(second); await controller.refresh();
    await visit(-2);
    // Reuse both forward positions with new pushes. Capture the pending input
    // before its first read, and return to a new entry with no explicit edits.
    type('31'); workflow(); email();
    const branchStart = await visit(-2);
    const branchEnd = await visit(2);
    assert.deepEqual({ fromWorkflow, older, newer, earlierAfterClear, cleared, branchStart, branchEnd }, {
      fromWorkflow: ['31', '31', ['31']], older: [first, first, ['31']], newer: [second, second, ['29']],
      earlierAfterClear: [first, first, ['31']], cleared: ['', '', ['31', '29']],
      branchStart: ['31', '31', ['31']], branchEnd: ['31', '31', ['31']]
    });
    assert.deepEqual(writes, []);
    // Returning via the main view tabs keeps live filters, but going Back
    // first and then pushing discards the former Operations entry entirely.
    assert.equal(await navigation.switchView('profile'), true);
    assert.equal(input.value, '', 'A hidden main view keeps no private search in its controls');
    assert.equal(await navigation.switchView('operations'), true); await settle();
    assert.equal(input.value, '31');
    type(second); await controller.refresh();
    await visit(-1);
    assert.equal(navigation.context().activeView, 'profile');
    assert.equal(await navigation.switchView('operations'), true); await settle();
    assert.equal(input.value, '');
    assert.deepEqual(reads.at(-1), { scope: '2', term: '' }, 'A fresh push cannot resend the discarded entry’s private term');
    controller.signedOut(); identity.clear();
    controller.setStaff(identity.accept(admin));
    assert.deepEqual(await visit(-2), ['', '', ['31', '29']], 'Reauthentication retires every saved search');
    type(first); await controller.refresh();
    controller.setStaff(identity.accept({ ...admin, id: '8' }));
    await activate();
    assert.equal(input.value, '', 'Another actor in the same library cannot inherit a search');
    type(first); await controller.refresh();
    controller.setStaff(identity.accept({ ...admin, id: '8', organizationId: 3 }));
    await activate();
    assert.equal(input.value, '', 'Reassigned staff cannot inherit their former library search');
    assert.deepEqual(reads.at(-1), { scope: '3', term: '' });
    controller.setStaff(identity.accept(staff()));
    await activate();
    assert.equal(controller.currentRoute().email.scope, '3');
    type(first);
    await activate();
    assert.equal(input.value, first, 'Restoring the same scope preserves the pending search');
    assert.deepEqual(reads.at(-1), { scope: '3', term: first });
    assert.equal(get('#email-count').textContent, '0 matching operations');
    router.pushOperationsRoute({ section: 'email', email: { scope: '2' } }, { replace: true });
    await activate();
    assert.equal(input.value, '', 'A restored route in another scope cannot inherit the term');
    assert.deepEqual(reads.at(-1), { scope: '2', term: '' });
    assert.equal(get('#email-count').textContent, '2 matching operations');
    type(second);
    controller.dispose(); navigation.dispose();
    assert.equal(input.value, '', 'Disposal removes even an unsent private search');
    assert.deepEqual(writes, []);
  });
  await fixture(async ({ load }) => {
    const { requireEmailHistoryPage } = await load('email-history');
    const data = { scope: '2', page: 1, pageSize: 25, count: 1, items: [row('71')] };
    for (const patch of [{ scope: 'all' }, { page: 2 }, { pageSize: 50 }, { count: 26 }, { count: -1 },
      { count: 2, items: [row('71'), row('71')] }, { items: [row('071')] },
      { items: [{ ...row('71'), organizationId: 1 }] }, { items: [{ ...row('71'), organizationId: null }] }]) {
      assert.throws(() => requireEmailHistoryPage({ ...data, ...patch }, '2'), /unreadable/);
    }
    for (const query of ['reference=72', 'status=sent', 'type=operational_test', 'beforeUtc=2026-10-01T00:00:00Z',
      'search=unrelated', 'search=071', 'search=7']) {
      assert.throws(() => requireEmailHistoryPage(data, '2', 1, new URLSearchParams(query)), /unreadable/);
    }
    const labels = ['Pre-send cancelled; send not started', 'Recipient address invalid'];
    const searchable = { ...data, items: [{ ...row('71'), canRetry: false, lastErrorCode: 'pre_send_cancelled',
      suppressionReason: 'recipient_invalid', detailLabels: labels, detailLabel: labels.join('; ') }] };
    for (const search of ['71', 'BUSINESS_E', 'ness event', 'CANCELLED; SEND', 'address invalid', 'IENT_INVALID', 'pre_send']) {
      assert.doesNotThrow(() => requireEmailHistoryPage(searchable, '2', 1, new URLSearchParams({ search })));
    }
    assert.throws(() => requireEmailHistoryPage(searchable, '2', 1, new URLSearchParams({ search: 'started; Recipient' })), /unreadable/);
    for (const codes of [{ lastErrorCode: null }, { lastErrorCode: 'recipient_invalid' }, { lastErrorCode: 'invented_code' }]) {
      const contradictory = { ...row('71'), ...codes, canRetry: false, detailLabels: ['Pre-send cancelled; send not started'] };
      assert.throws(() => requireEmailHistoryPage({ ...data, items: [contradictory] }, '2', 1,
        new URLSearchParams({ search: 'Pre-send cancelled' })), /unreadable/);
    }
    for (const version of ['email-v1', 'AQ==', 'AAAAAAAAAAE']) {
      assert.throws(() => requireEmailHistoryPage({ ...data, items: [{ ...row('71'), version }] }, '2'), /unreadable/);
    }
    for (const patch of [{ sentUtc: '2026-11-01T06:30:00.000Z' }, { status: 'sent', canRetry: false, sentUtc: null },
      { versionConflict: true }, { createdUtc: '2026-02-30T06:01:00Z' }, { typeLabel: 'Operational test' },
      { detailLabel: 'Provider accepted' }, { notificationLabel: 'Automatic assignment notification' }]) {
      const impossible = { ...data, items: [{ ...row('71'), ...patch }] };
      for (const query of ['', 'reference=71']) {
        assert.throws(() => requireEmailHistoryPage(impossible, '2', 1, new URLSearchParams(query)), /unreadable/);
      }
    }
    const earlier = { ...row('9007199254740993'), createdUtc: '2026-11-01T06:30:00.1234566Z' };
    const newer = row('9007199254740994');
    assert.throws(() => requireEmailHistoryPage({ ...data, count: 2, items: [earlier, newer] }, '2'), /unreadable/);
    assert.doesNotThrow(() => requireEmailHistoryPage({ ...data, count: 2, items: [newer, earlier] }, '2'));
    assert.throws(() => requireEmailHistoryPage({ ...data, count: 2, items: [{ ...earlier, createdUtc: newer.createdUtc }, newer] }, '2'), /unreadable/);
    assert.doesNotThrow(() => requireEmailHistoryPage({ ...data, count: 0, items: [] }, '2', 1, new URLSearchParams('search=absent')));
    assert.throws(() => requireEmailHistoryPage({ ...data, count: 50, items: Array.from({ length: 25 }, (_, i) => row(String(i + 1))) },
      '2', 2), /unreadable/);
    assert.doesNotThrow(() => requireEmailHistoryPage({ ...data, count: 0, items: [] }, '2', 3, new URLSearchParams('reference=71')));
  });
  await fixture(async ({ load, get }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory, requireEmailHistoryPage } = await load('email-history');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const staffRow = { ...row('73'), deliveryClass: 'staff_authorization_sensitive', typeLabel: 'Staff notification' };
    const automatic = { ...staffRow, recipientAddressKind: 'automatic_assignment', notificationLabel: 'Automatic assignment notification' };
    const general = { ...staffRow, id: '72', recipientAddressKind: 'new_request', notificationLabel: 'New patron purchase request notification' };
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity,
      request: async url => page(url, [automatic, general, { ...staffRow, id: '71', recipientAddressKind: 'notification_email' }]) });
    history.setStaff(owner); history.activate(); await history.refresh();
    const rows = get('#email-operations-table').querySelectorAll('tbody tr');
    assert.equal(rows.length, 3);
    assert.match(rows[0].textContent, /Automatic assignment notification/);
    assert.match(rows[1].textContent, /New patron purchase request notification/);
    assert.match(rows[2].textContent, /Staff notification/);
    assert.doesNotMatch(rows[2].textContent, /Automatic assignment|New patron/);
    for (const patch of [{ notificationLabel: general.notificationLabel }, { notificationLabel: 'Unrelated' },
      { typeLabel: automatic.notificationLabel }]) {
      assert.throws(() => requireEmailHistoryPage({ scope: '2', page: 1, pageSize: 25, count: 1,
        items: [{ ...automatic, ...patch }] }, '2'), /unreadable/);
    }
    history.dispose();
  });
  const priorTimezone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    await fixture(async ({ load }) => {
      const { emailHistoryDateBounds } = await load('email-history');
      assert.deepEqual(emailHistoryDateBounds('2026-03-08', '2026-03-08'), { fromUtc: '2026-03-08T05:00:00.000Z', beforeUtc: '2026-03-09T04:00:00.000Z' });
      assert.deepEqual(emailHistoryDateBounds('2026-11-01', '2026-11-01'), { fromUtc: '2026-11-01T04:00:00.000Z', beforeUtc: '2026-11-02T05:00:00.000Z' });
      assert.deepEqual(emailHistoryDateBounds('2026-01-01', '2026-01-02'), { fromUtc: '2026-01-01T05:00:00.000Z', beforeUtc: '2026-01-03T05:00:00.000Z' });
      assert.throws(() => emailHistoryDateBounds('2026-02-30', ''), /valid/);
      assert.throws(() => emailHistoryDateBounds('2026-11-02', '2026-11-01'), /before/);
      assert.throws(() => emailHistoryDateBounds('', '9999-12-31'), /supported range/);
    });
  } finally { if (priorTimezone === undefined) delete process.env.TZ; else process.env.TZ = priorTimezone; }

  await fixture(async ({ load, get }) => {
    assert.equal(get('#email-status option[value="failed"]').textContent, 'Failed or unconfirmed');
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory } = await load('email-history');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const cancelled = { id: '9007199254740993', organizationId: 2, status: 'pending', attemptCount: 0,
      lastErrorCode: 'pre_send_cancelled', detailLabel: 'Pre-send cancelled; send not started',
      deliveryClass: 'business_event', typeLabel: 'Business event', canRetry: false, createdUtc: '2026-11-01T06:30:00Z' };
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity, request: async (url, options) => {
      assert.equal(options.body.search, 'pre_send_cancelled');
      return page(url, [cancelled]);
    } });
    history.setStaff(owner); history.activate(); history.setRoute({ search: 'pre_send_cancelled' }); await history.refresh();
    assert.match(get('#email-operations-table').textContent, /Queued.*Pre-send cancelled; send not started/);
    assert.match(get('#email-count').textContent, /1 matching operation/);
    assert.equal(get('#email-operations-table button'), null);
    history.dispose();
  });

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory } = await load('email-history');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const reads = [], routes = [], retries = [];
    const rows = Array.from({ length: 60 }, (_, index) => ({ ...row((9007199254740993n + BigInt(index)).toString()),
      createdUtc: new Date(Date.UTC(2026, 10, 1, 12, -index)).toISOString() }));
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity,
      onRouteChange: () => routes.push(history.route()), onRetry: value => retries.push(value), request: async (url, init) => {
        reads.push({ url: new URL(url, 'https://localhost'), init });
        const query = reads.at(-1).url.searchParams;
        if (init.body?.search === 'missing') return page(url, [], { page: 1 });
        if (init.body?.search === 'failure') throw new Error('History dependency failed');
        if (query.get('reference') || query.get('scope') === 'system') return page(url, [], { page: 1 });
        const accepted = Math.min(Number(query.get('page')), 3);
        return page(url, rows.slice((accepted - 1) * 25, accepted * 25), { count: rows.length, page: accepted });
      } });
    history.setStaff(owner); history.activate(); await history.refresh();
    assert.match(get('#email-count').textContent, /60 matching operations/);
    assert.match(get('#email-page').textContent, /Showing 1–25 of 60.*Page 1/);
    assert.equal(get('#email-operations-table').querySelectorAll('tbody tr').length, 25);
    assert.match(get('#email-operations-table').textContent, /9007199254740993/);
    assert.equal(get('#email-operations-table').querySelectorAll('img,b,script').length, 0);
    assert.deepEqual([...get('#email-operations-table').querySelectorAll('th')].map(node => node.textContent), ['Reference', 'Created', 'Status', 'Type / detail', 'Library / recipient', 'Action']);
    get('#email-operations-table button').click(); assert.equal(retries[0].id, '9007199254740993');
    get('#email-next').click(); await settle();
    assert.equal(reads.at(-1).url.searchParams.get('page'), '2');
    assert.match(get('#email-page').textContent, /Showing 26–50 of 60/);
    const change = (field, value) => { get(`#email-${field === 'scope' ? 'view-scope' : field}`).value = value; get(`#email-${field === 'scope' ? 'view-scope' : field}`).dispatchEvent(new dom.window.Event(field === 'search' ? 'input' : 'change')); };
    for (const [field, value] of [['scope', 'system'], ['status', 'suppressed'], ['type', 'operational_test'], ['sort', 'oldest'], ['from', '2026-11-01'], ['through', '2026-11-01']]) {
      change(field, value); await settle();
      assert.equal(reads.at(-1).url.searchParams.get('page'), '1', field);
    }
    const query = reads.at(-1).url.searchParams;
    for (const [key, expected] of [['scope', 'system'], ['status', 'suppressed'], ['type', 'operational_test'], ['sort', 'oldest']]) assert.equal(query.get(key), expected);
    assert.ok(query.get('fromUtc')); assert.ok(query.get('beforeUtc'));
    assert.match(get('#email-timezone').textContent, /Through includes the whole local day/);
    change('search', 'missing'); await history.refresh();
    assert.match(get('#email-count').textContent, /0 matching operations/);
    assert.match(get('#email-operations-table').textContent, /No email operations match/);
    change('search', 'failure'); await history.refresh();
    assert.match(get('#email-history-status').textContent, /History dependency failed/);
    assert.equal(get('#email-count').textContent, ''); assert.equal(get('#email-next').disabled, true);
    get('#email-clear').click(); await settle();
    const cleared = reads.at(-1).url.searchParams;
    assert.equal(cleared.get('scope'), 'all'); assert.equal(cleared.get('sort'), 'newest'); assert.equal(cleared.get('page'), '1');
    for (const field of ['search', 'status', 'type', 'fromUtc', 'beforeUtc', 'reference']) assert.equal(cleared.has(field), false, field);
    history.setRoute({ scope: '2', page: '999' }); await history.refresh();
    assert.equal(history.route().page, 3, 'accepted server page clamping becomes current route state');
    assert.equal(routes.at(-1).page, 3);
    history.setRoute({ scope: '2', reference: '9223372036854775807' }); await history.refresh();
    assert.equal(reads.at(-1).url.searchParams.get('reference'), '9223372036854775807');
    assert.equal(get('#email-reference-context').hidden, false);
    assert.match(get('#email-reference-value').textContent, /9223372036854775807/);
    get('#email-reference-clear').click(); await settle();
    assert.equal(reads.at(-1).url.searchParams.has('reference'), false); assert.equal(history.route().page, 1);
    assert.equal(dom.window.document.activeElement, get('#email-search'));
    const beforeInvalid = reads.length;
    history.setRoute({ from: '2026-11-02', through: '2026-11-01' }); assert.equal(await history.refresh(), false);
    assert.equal(reads.length, beforeInvalid, 'invalid local date bounds never reach the API');
    assert.match(get('#email-history-status').textContent, /From must be on or before Through/);
    assert.ok(reads.every(read => !read.init.method || read.init.method === 'GET' ||
      read.init.method === 'POST' && read.url.pathname === '/api/asap/staff/email-operations/search'), 'history never requests sending, retries, or retirement');
    history.dispose();
  });

  for (const outcome of ['success', 'failure']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createEmailHistory } = await load('email-history');
      const identity = createSessionIdentity(), owner = identity.accept(staff());
      const pending = [];
      const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity,
        request: (url, init) => new Promise((resolve, reject) => pending.push({ url, init, resolve, reject })) });
      history.setStaff(owner); history.activate(); const old = history.refresh();
      get('#email-sort').value = 'oldest'; get('#email-sort').dispatchEvent(new dom.window.Event('change'));
      assert.equal(pending[0].init.signal.aborted, true);
      assert.equal(get('#email-count').textContent, '');
      assert.equal(get('#email-view-scope').options.length, 2, 'old library choices are absent while loading');
      pending[1].resolve(page(pending[1].url, [row('9007199254740995')])); await settle();
      if (outcome === 'failure') pending[0].reject(new Error('Stale query failed'));
      else pending[0].resolve(page(pending[0].url, [row('9007199254740993')]));
      await old;
      assert.match(get('#email-operations-table').textContent, /9007199254740995/);
      assert.doesNotMatch(get('#email-history-status').textContent, /Stale/);
      assert.doesNotMatch(get('#email-operations-table').textContent, /9007199254740993/);
      const previousEpoch = history.refresh();
      identity.clear(); history.setStaff(null); const replacement = identity.accept(staff()); history.setStaff(replacement);
      assert.equal(pending[2].init.signal.aborted, true);
      const current = history.refresh();
      pending[3].resolve(page(pending[3].url, [row('9223372036854775807')])); await current;
      pending[2].reject(new Error('Prior session failed')); await previousEpoch;
      assert.match(get('#email-operations-table').textContent, /9223372036854775807/);
      assert.doesNotMatch(get('#email-history-status').textContent, /Prior session/);
      history.dispose();
    });
  }

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory } = await load('email-history');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    let held = null, release;
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity, request: async url => {
      if (held) { const wait = held; held = null; await wait; }
      return pageOf25(url);
    } });
    history.setStaff(owner); history.activate(); await history.refresh();
    held = new Promise(resolve => { release = resolve; });
    get('#email-next').focus(); get('#email-next').click();
    assert.equal(dom.window.document.activeElement, get('#email-operations-table'));
    get('#email-search').focus(); release(); await settle();
    assert.equal(dom.window.document.activeElement, get('#email-search'), 'a delayed pager cannot take focus back from deliberate input');
    get('#email-prev').focus(); get('#email-prev').click(); await settle();
    assert.equal(get('#email-prev').disabled, true);
    assert.equal(dom.window.document.activeElement, get('#email-operations-table'), 'unavailable page boundary keeps stable results focus');
    get('#email-next').focus(); get('#email-next').click(); await settle();
    assert.equal(dom.window.document.activeElement, get('#email-next'), 'an available pager regains keyboard focus');
    history.dispose();
  });

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory } = await load('email-history');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const pending = [];
    let first = true;
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity, request: async (url, init) => {
      if (first) { first = false; return pageOf25(url); }
      return new Promise((resolve, reject) => pending.push({ url, init, resolve, reject }));
    } });
    history.setStaff(owner); history.activate(); await history.refresh();
    get('#email-next').click();
    assert.equal(new URL(pending[0].url, 'https://localhost').searchParams.get('page'), '2');
    get('#email-view-scope').value = 'system'; get('#email-view-scope').dispatchEvent(new dom.window.Event('change'));
    assert.equal(pending[0].init.signal.aborted, true);
    assert.equal(new URL(pending[1].url, 'https://localhost').searchParams.get('page'), '1');
    pending[1].resolve(page(pending[1].url, [{ ...row('9223372036854775807'), organizationId: 1 }])); await settle();
    pending[0].resolve(page(pending[0].url, [row('9007199254740995')], { count: 60 })); await settle();
    assert.equal(get('#email-view-scope').value, 'system');
    assert.match(get('#email-page').textContent, /Page 1/);
    assert.match(get('#email-count').textContent, /1 matching operation/);
    assert.doesNotMatch(get('#email-operations-table').textContent, /9007199254740995/);
    history.dispose();
  });

  await fixture(async ({ load, get }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createEmailHistory } = await load('email-history');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const listed = row('9007199254740993'), retries = [];
    let exact = null;
    const history = createEmailHistory({ root: get('#operations-view'), sessionIdentity: identity,
      selectSnapshot: value => exact || value, onRetry: value => retries.push(value), request: async url => page(url, [listed]) });
    history.setStaff(owner); history.activate(); await history.refresh();
    const staleButton = get('#email-operations-table button'); assert.ok(staleButton);
    staleButton.focus();
    exact = { id: listed.id, organizationId: 2, status: 'sent', deliveryClass: 'operational_test', typeLabel: 'Operational test',
      createdUtc: listed.createdUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', canRetry: false };
    staleButton.click();
    assert.equal(retries.length, 0, 'a newer exact poll revokes a previously rendered retry button at dispatch');
    assert.match(get('#email-operations-table').textContent, /Provider accepted/);
    assert.doesNotMatch(get('#email-operations-table').textContent, /mail_not_configured/, 'newer complete evidence does not retain old detail');
    assert.equal(get('#email-operations-table button'), null);
    assert.equal(get('#email-operations-table').ownerDocument.activeElement, get('#email-operations-table'),
      'A revoked Retry hands keyboard focus to the results region.');
    history.dispose();
  });

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await load('operations-controller');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.2`;
    dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, status: 'pending', pending: true }));
    const reads = [], posts = [];
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') { posts.push(path); throw new Error('History must never send.'); }
        reads.push(path); const url = new URL(path, 'https://localhost');
        if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog(libraries) };
        if (url.pathname.endsWith('/workflow/queues')) return queuePage(path);
        if (url.pathname.endsWith('/test-context')) return { code: 'ok', data: { organizationId: Number(url.searchParams.get('organizationId')),
          scopeName: 'Saved scope', recipient: 'admin@example.org', fromAddress: 'saved@example.org', deliveryMode: 'postmark', state: 'ready', configurationVersion: 'A'.repeat(64) } };
        if (url.pathname.endsWith(`/email-operations/${id}`)) return { code: 'ok', data: { id, organizationId: 2, operationId, deliveryClass: 'operational_test',
          status: 'failed', lastErrorCode: 'provider_timeout', version: 'AAAAAAAAAAI=' } };
        if (url.pathname.endsWith('/email-operations')) return page(path, []);
        return { items: [] };
      } });
    controller.setStaff(owner); controller.activate(); await controller.openEmailScope(2);
    assert.equal(get('#email-test-scope').value, '2');
    assert.match(get('#operations-email-test').textContent, new RegExp(id));
    assert.equal(get('#send-test-email').disabled, true);
    const exactReads = reads.filter(path => path.includes(`/email-operations/${id}?`)).length;
    get('#email-view-scope').value = 'system'; get('#email-view-scope').dispatchEvent(new dom.window.Event('change')); await settle();
    get('#email-status').value = 'sent'; get('#email-status').dispatchEvent(new dom.window.Event('change')); await settle();
    get('#email-clear').click(); await settle();
    assert.equal(get('#email-test-scope').value, '2', 'history changes and Clear preserve explicit saved test scope');
    assert.equal(controller.currentRoute().testScope, '2');
    assert.equal(reads.filter(path => path.includes(`/email-operations/${id}?`)).length, exactReads, 'history controls do not restart exact test observation');
    assert.equal(get('#send-test-email').disabled, true);
    assert.equal(get('#email-operations-table').textContent.includes(id), false, 'filtered-out recovery is never inserted into counted rows');
    await controller.refresh();
    assert.ok(reads.filter(path => path.includes(`/email-operations/${id}?`)).length > exactReads, 'the main Refresh reconciles the original test');
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).unconfirmed, false);
    assert.equal(posts.length, 0);
    dom.window.sessionStorage.removeItem(key);
    const setItem = dom.window.Storage.prototype.setItem;
    try {
      dom.window.Storage.prototype.setItem = () => { throw new Error('Storage unavailable'); };
      get('#email-test-scope').value = '1'; get('#email-test-scope').dispatchEvent(new dom.window.Event('change'));
      assert.equal(get('#email-test-scope').value, '2', 'explicit test-scope departure cannot drop the only unresolved reference when retention fails');
      assert.equal(get('#send-test-email').disabled, true);
      assert.match(get('#operations-email-test').textContent, /recovery reference could not be retained/);
    } finally { dom.window.Storage.prototype.setItem = setItem; }
    controller.dispose();
  });

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await load('operations-controller');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
    dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, status: 'failed', lastErrorCode: 'mail_not_configured',
      pending: false, version: 'AAAAAAAAAAE=' }));
    let posts = 0;
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') { posts++; throw new Error('No dispatch allowed.'); }
        const url = new URL(path, 'https://localhost');
        if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog() };
        if (url.pathname.endsWith('/workflow/queues')) return queuePage(path);
        if (url.pathname.endsWith('/test-context')) return { code: 'ok', data: { organizationId: 1, scopeName: 'System',
          deliveryMode: 'postmark', state: 'ready', configurationVersion: 'A'.repeat(64) } };
        if (url.pathname.endsWith(`/email-operations/${id}`)) throw Object.assign(new Error('Exact status unavailable'), { status: 503 });
        if (url.pathname.endsWith('/email-operations')) return page(path, [{ ...row(id), organizationId: 1, deliveryClass: 'operational_test' }]);
        return { items: [] };
      } });
    controller.setStaff(owner); controller.activate(); await controller.refresh();
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).unconfirmed, true);
    assert.equal(get('#send-test-email').disabled, true);
    assert.equal(get('#email-operations-table button'), null, 'an unreadable exact lookup cannot restore remembered retry permission from a stale certified list row');
    assert.match(get('#email-count').textContent, /1 matching operation/);
    assert.equal(posts, 0);
    controller.dispose();
  });
  for (const scenario of ['exact conflict', 'visible timeout', 'padded failure code',
    'full storage', 'write failure', 'history conflict flag']) await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await load('operations-controller');
    const identity = createSessionIdentity(), owner = identity.accept(staff());
    const id = '71', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
    const storage = dom.window.sessionStorage;
    storage.setItem(key, JSON.stringify({ operationId, id, status: 'pending', pending: true }));
    let code = scenario === 'exact conflict' ? 'provider_timeout' : 'mail_not_configured';
    let listedCode = ['exact conflict', 'visible timeout'].includes(scenario) ? 'provider_timeout' : 'mail_not_configured';
    let version = 'AAAAAAAAAAE=', posts = 0;
    const options = { root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') { posts++; throw new Error('No dispatch allowed.'); }
        const url = new URL(path, 'https://localhost');
        if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog(libraries) };
        if (url.pathname.endsWith('/workflow/queues')) return queuePage(path);
        if (url.pathname.endsWith('/test-context')) return { code: 'ok', data: { organizationId: 1, scopeName: 'System',
          deliveryMode: 'postmark', state: 'ready', configurationVersion: 'A'.repeat(64) } };
        const listed = { ...row(id), organizationId: 1, deliveryClass: 'operational_test', version,
          lastErrorCode: listedCode, canRetry: listedCode === 'mail_not_configured' };
        if (url.pathname.endsWith(`/email-operations/${id}`)) return { code: 'ok', data: { ...listed, operationId, lastErrorCode: code } };
        return page(path, [scenario === 'history conflict flag' ? { ...listed, versionConflict: true } : listed]);
      } };
    const open = () => {
      const controller = createOperationsController(options);
      controller.setStaff(owner); controller.activate();
      return controller;
    };
    let controller = open(); await controller.refresh();
    if (scenario === 'history conflict flag') {
      assert.match(get('#email-history-status').textContent, /unreadable response/);
      assert.equal(get('#email-operations-table button'), null);
      assert.equal(posts, 0);
      controller.dispose();
      return;
    }
    if (scenario === 'full storage' || scenario === 'write failure') {
      assert.equal(get('#send-test-email').disabled, false);
      assert.ok(get('#email-operations-table button'));
      const storagePrototype = dom.window.Storage.prototype, setItem = storagePrototype.setItem;
      if (scenario === 'full storage') {
        let low = 0, high = 5_000_000;
        while (low < high) {
          const size = Math.ceil((low + high) / 2);
          try { storage.setItem('filler', 'x'.repeat(size)); low = size; }
          catch (error) { assert.equal(error.name, 'QuotaExceededError'); high = size - 1; }
        }
        assert.throws(() => storage.setItem('extra-key', 'x'), { name: 'QuotaExceededError' });
      } else {
        storagePrototype.setItem = function (name, value) {
          if (name === key && JSON.parse(value).versionConflict) throw new Error('Conflict write unavailable');
          return setItem.call(this, name, value);
        };
      }
      try {
        listedCode = 'provider_timeout';
        await controller.refresh();
        assert.equal(get('#send-test-email').disabled, true);
        assert.equal(get('#email-operations-table button'), null);
        get('#send-test-email').click();
        assert.equal(posts, 0);
        if (scenario === 'write failure') {
          assert.equal(JSON.parse(storage.getItem(key)).unconfirmed, false);
          assert.equal(controller.inspectDeparture().blocked, true);
          const scope = get('#email-test-scope');
          scope.value = '2';
          scope.dispatchEvent(new dom.window.Event('change'));
          assert.equal(scope.value, '1', 'a stored record without the conflict cannot authorize a scope change');
          assert.equal(await controller.openEmailScope(2), false);
          listedCode = 'mail_not_configured';
          await controller.refresh();
          assert.equal(get('#send-test-email').disabled, true);
          get('#send-test-email').click();
          assert.equal(posts, 0);
          storagePrototype.setItem = setItem;
          assert.equal(controller.inspectDeparture().blocked, false);
          await controller.openEmailScope(2);
          assert.equal(scope.value, '2', 'scope can change once the conflict has been written');
          assert.equal(JSON.parse(storage.getItem(key)).versionConflict, true);
          controller.dispose();
          return;
        }
        assert.equal(JSON.parse(storage.getItem(key)).versionConflict, true);
        storage.removeItem('filler');
        // A later list agreeing with the old exact result cannot resolve a known conflict.
        listedCode = 'mail_not_configured';
      } finally { storagePrototype.setItem = setItem; }
    }
    if (scenario === 'padded failure code') {
      assert.ok(get('#email-operations-table button'));
      code = 'mail_not_configured ';
      await controller.refresh();
      assert.equal(JSON.parse(storage.getItem(key)).lastErrorCode, 'mail_not_configured');
      assert.equal(JSON.parse(storage.getItem(key)).unconfirmed, false);
      assert.equal(get('#send-test-email').disabled, false);
      assert.ok(get('#email-operations-table button'), 'padding does not invalidate retry evidence');
      controller.dispose();
      return;
    }
    if (scenario === 'exact conflict') {
      assert.equal(JSON.parse(storage.getItem(key)).lastErrorCode, 'provider_timeout');
      code = 'mail_not_configured';
      await controller.refresh();
      assert.equal(JSON.parse(storage.getItem(key)).lastErrorCode, 'provider_timeout');
    }
    assert.equal(JSON.parse(storage.getItem(key)).unconfirmed, true);
    assert.match(get('#email-operations-table').textContent, /Acceptance unconfirmed/);
    controller.dispose();
    controller = open(); await controller.refresh();
    assert.equal(get('#send-test-email').disabled, true);
    assert.equal(get('#email-operations-table button'), null);
    get('#send-test-email').click();
    assert.equal(posts, 0);
    version = 'AAAAAAAAAAI=';
    listedCode = 'mail_not_configured';
    await controller.refresh();
    assert.equal(JSON.parse(storage.getItem(key)).unconfirmed, false);
    assert.ok(get('#email-operations-table button'), 'a newer consistent observation restores eligibility');
    controller.dispose();
  });
  console.log('Email history server queries, local dates, exact references, paging, epochs, focus and independent test recovery passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
