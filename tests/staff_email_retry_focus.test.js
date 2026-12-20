const assert = require('node:assert/strict');
const { fixture, emailHistoryPage, organizationCatalog, queuePage } = require('./helpers/staff-controller.cjs');
const settle = async () => { for (let i = 0; i < 14; i++) await new Promise(resolve => setImmediate(resolve)); };
const staff = () => ({ id: '7', tenantId: 'tenant', authenticationEmail: 'admin@example.org', role: 'super_admin', organizationId: 1, version: 'v1' });
const libraries = [{ id: 2, name: 'Library Two', organizationCodeId: 2, isActive: true }, { id: 3, name: 'Library Three', organizationCodeId: 2, isActive: true }];

(async () => {
  for (const movement of ['stay', 'filter', 'page', 'scope', 'session', 'rejected']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await load('operations-controller');
      const identity = createSessionIdentity(), owner = identity.accept(staff());
      const id = '9007199254740993', posts = [];
      let release, reject, status = 'failed';
      const pending = new Promise((resolve, fail) => { release = resolve; reject = fail; });
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
          const url = new URL(path, 'https://localhost');
          const search = url.pathname === '/api/asap/staff/email-operations/search';
          if (init.method === 'POST' && !search) { init.beforeDispatch(); posts.push({ path, init }); return pending; }
          if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog(libraries) };
          if (url.pathname.endsWith('/workflow/queues')) return queuePage(path);
          if (url.pathname.endsWith('/test-context')) return { code: 'ok', data: { organizationId: 1,
            scopeName: 'System', deliveryMode: 'postmark', state: 'ready', configurationVersion: 'A'.repeat(64) } };
          if (url.pathname.endsWith('/email-operations') || search) return emailHistoryPage({ count: 60, libraries,
            items: Array.from({ length: 25 }, (_, i) => ({
              id: i === 0 && url.searchParams.get('page') === '1' ? id : String(Number(url.searchParams.get('page')) * 25 + i),
              organizationId: url.searchParams.get('scope') === 'system' ? 1 : 2, status, deliveryClass: 'business_event', typeLabel: 'Business event',
              lastErrorCode: status === 'failed' ? 'mail_not_configured' : null, canRetry: status === 'failed',
              version: status === 'failed' ? 'AAAAAAAAAAE=' : 'AAAAAAAAAAI=' })) }, path);
          return { items: [] };
        } });
      controller.setStaff(owner); controller.activate({ section: 'email' }); await controller.refresh();
      const retry = get('#email-operations-table button'); retry.focus(); retry.click();
      assert.equal(posts.length, 1);
      assert.equal(posts[0].init.body.version, 'AAAAAAAAAAE=', 'focus handoff preserves the certified rowversion');
      assert.equal(dom.window.document.activeElement, get('#email-operations-table'), `${movement}: pending Retry retains stable focus`);
      let expected = '#email-operations-table';
      if (movement === 'filter') {
        get('#email-search').focus(); get('#email-search').value = 'Business event';
        get('#email-search').dispatchEvent(new dom.window.Event('input'));
        get('#email-filters').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
        expected = '#email-search';
      }
      if (movement === 'page') {
        get('#email-next').focus(); get('#email-next').click(); expected = '#email-next';
      }
      if (movement === 'scope') {
        get('#email-view-scope').focus(); get('#email-view-scope').value = 'system';
        get('#email-view-scope').dispatchEvent(new dom.window.Event('change')); expected = '#email-view-scope';
      }
      if (movement === 'session') {
        identity.clear(); controller.signedOut(); controller.setStaff(identity.accept(staff()));
        controller.activate({ section: 'email' }); get('#email-search').focus(); expected = '#email-search';
      }
      await settle();
      if (movement === 'rejected') {
        reject(Object.assign(new Error('Retry was rejected.'), { status: 400 }));
        expected = `[data-email-retry-id="${id}"]`;
      } else {
        status = 'pending';
        release({ code: 'queued', data: { id, dispatchDelayed: false, version: 'AAAAAAAAAAI=' } });
      }
      await settle();
      assert.equal(dom.window.document.activeElement, get(expected), `${movement}: completed Retry respects current query/session and deliberate focus`);
      assert.equal(posts.length, 1, 'focus recovery never dispatches another operation');
      controller.dispose();
    });
  }
  for (const outcome of ['rejected', 'refreshed', 'moved', 'missing', 'failed', 'retired']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await load('operations-controller');
      const identity = createSessionIdentity(), owner = identity.accept({ ...staff(), role: 'admin', organizationId: 2 });
      const listed = { id: '71', organizationId: 2, status: 'failed', lastErrorCode: 'mail_not_configured',
        suppressionReason: null, createdUtc: '2026-11-02T12:00:00Z', sentUtc: null, attemptCount: 1, canRetry: true,
        version: 'AAAAAAAAAAE=', organizationVersion: 'AAAAAAAAAAM=', deliveryMode: 'unknown',
        deliveryClass: 'business_event', recipientAddressKind: null, typeLabel: 'Business event',
        detailLabel: 'Email transport not configured', detailLabels: ['Email transport not configured'],
        requestId: '11', scopeName: 'Two', notificationLabel: 'Patron confirmation',
        intendedRecipient: 'reader@example.org', recipientRestricted: false };
      const other = { ...listed, id: '55', version: 'AAAAAAAAAAI=', requestId: '12' };
      const command = Promise.withResolvers(), reload = Promise.withResolvers(), writes = [];
      const region = get('#email-operations-table'), doc = dom.window.document;
      let reloading = false;
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
          const url = new URL(path, dom.window.location.origin);
          if (init.method === 'POST') {
            init.beforeDispatch(); writes.push([path, init.body]); return command.promise;
          }
          if (url.pathname.endsWith('/workflow/queues')) return queuePage(path);
          if (url.pathname.endsWith('/test-context')) return { code: 'ok', data: { organizationId: 2,
            scopeName: 'Two', deliveryMode: 'postmark', state: 'ready', configurationVersion: 'A'.repeat(64) } };
          if (url.pathname.endsWith('/55/detail')) return { operation: other, subject: 'Subject', preview: 'Stored',
            fromAddress: 'sender@example.org', fromName: null, lastAttemptUtc: other.createdUtc, nextAttemptUtc: null,
            suppressedUtc: null, deliveredUtc: null, providerMessageId: null, incompleteHistory: true };
          if (!url.pathname.endsWith('/email-operations')) throw new Error('Unexpected read');
          if (!writes.length) return emailHistoryPage({ items: [listed, other] }, path);
          reloading = true;
          await reload.promise;
          const queued = { ...listed, canRetry: false, status: 'pending', version: 'AAAAAAAAAAQ=',
            lastErrorCode: null, detailLabel: null, detailLabels: [] };
          return emailHistoryPage({ items: outcome === 'missing' ? [queued] : [queued, other] }, path);
        } });
      controller.setStaff(owner); controller.activate({ section: 'email' });
      assert.equal(await controller.refresh(), true);
      const retry = get('[data-email-retry-id="71"]');
      retry.focus(); retry.click();
      const reference = () => get('[data-email-reference="55"]');
      reference().focus(); reference().click(); await settle();
      assert.match(get('#email-detail-content').textContent, /Stored/);
      get('#email-detail-close').click();
      assert.equal(doc.activeElement, reference());
      assert.equal(get('[data-email-retry-id="55"]').disabled, true);
      if (outcome === 'rejected') {
        command.reject(Object.assign(new Error('Already changed'), { status: 409, response: { code: 'stale_version', data: null } }));
        await settle();
        assert.equal(reloading, false);
        assert.equal(get('[data-email-retry-id="55"]').disabled, false);
        assert.ok(doc.activeElement === reference(), 'Unlocking a different rejected retry preserves the reference');
      } else {
        command.resolve({ code: 'queued', data: { id: '71', dispatchDelayed: false, version: 'AAAAAAAAAAQ=' } });
        await settle();
        assert.ok(reloading && region.getAttribute('aria-busy') === 'true');
        assert.equal(doc.activeElement, region);
        if (outcome === 'moved') { get('#email-search').focus(); region.focus(); }
        if (outcome === 'retired') { identity.clear(); controller.signedOut(); get('[data-view="queue"]').focus(); }
        if (outcome === 'failed') reload.reject(Object.assign(new Error('Unavailable'), { status: 503 }));
        else reload.resolve();
        await settle();
        if (outcome === 'refreshed') assert.ok(reference() && doc.activeElement === reference());
        else if (outcome === 'retired') assert.equal(doc.activeElement, get('[data-view="queue"]'));
        else assert.equal(doc.activeElement, region, outcome);
        if (outcome === 'missing' || outcome === 'retired') assert.equal(reference(), null);
        if (outcome === 'failed') assert.match(region.textContent, /unavailable/);
        assert.equal(get('[data-email-retry-id="71"]'), null, 'The superseded Retry must not return');
        retry.click(); await settle();
      }
      assert.deepEqual(writes, [['/api/asap/staff/email-operations/71/retry', { version: listed.version }]]);
      controller.dispose();
    });
  }
  console.log('Email retry focus stays useful while pending and respects changed filter/page/scope/session after completion');
})().catch(error => { console.error(error); process.exitCode = 1; });
