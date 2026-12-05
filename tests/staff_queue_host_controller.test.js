const assert = require('node:assert/strict');
const { fixture, titleQueuePage } = require('./helpers/staff-controller.cjs');
const staff = { id: '20', tenantId: 'a', authenticationEmail: 'a@example.org', role: 'super_admin', organizationId: 1 };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };

(async () => {
  await fixture(async ({ load, get }) => {
    const session = (await load('session-identity')).createSessionIdentity();
    const { createCopyCounts } = await load('copy-counts');
    const reads = [];
    const counts = createCopyCounts({ root: document, sessionIdentity: session, getScope: () => '2',
      request() { const pending = deferred(); reads.push(pending); return pending.promise; } });
    const firstOwner = session.accept(staff);
    const old = counts.refresh();
    counts.signedOut(); session.clear();
    session.accept({ ...staff, id: '21', role: 'admin', organizationId: 2 });
    const current = counts.refresh();
    reads[1].resolve({ scope: '2', openCount: 1, closedCount: 0 }); await current;
    reads[0].resolve({ scope: '2', openCount: 99, closedCount: 99 }); await old;
    await counts.refresh(firstOwner);
    assert.equal(reads.length, 2, 'A late mutation callback from the previous actor cannot start another read.');
    assert.equal(get('[data-view="additional-copies"] [data-copy-count]').textContent, ' (1)');
    assert.equal(get('[data-copy-status="closed"]').textContent, 'Closed (0)');
    counts.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createDetailHost } = await load('detail-host');
    const host = createDetailHost({ root: get('#request-dialog') });
    const firstRoot = document.createElement('section');
    const secondRoot = document.createElement('section');
    let disposed = 0, closed = 0;
    const first = host.acquire({ dispose() { disposed += 1; }, onClose() {} });
    first.content.append(firstRoot); first.show();
    const second = host.acquire({ dispose() {}, onClose() { closed += 1; } });
    assert.equal(disposed, 1, 'old owner disposes before replacement mounts');
    assert.equal(firstRoot.isConnected, false);
    assert.equal(first.content.isConnected, false, 'retired content root cannot reach the replacement DOM');
    assert.equal(first.isCurrent(), false);
    first.heading('Stale', 'Stale'); first.show();
    second.content.append(secondRoot); second.heading('Current', 'Current'); second.show();
    const resume = host.suspendForSearch();
    assert.equal(get('#request-dialog').open, false);
    assert.equal(host.isOpen(), true, 'suspension preserves the mounted departure owner');
    assert.equal(second.isCurrent(), true);
    second.show(); assert.equal(get('#request-dialog').open, false, 'a retained read cannot stack a suspended detail above Search');
    resume(); assert.equal(get('#request-dialog').open, true);
    get('#request-dialog').dispatchEvent(new dom.window.Event('cancel', { cancelable: true }));
    assert.equal(closed, 1);
    assert.equal(get('#request-dialog-title').textContent, 'Current');
    first.release();
    assert.equal(second.isCurrent(), true, 'retired lease cannot release a current owner');
    second.release(); assert.equal(secondRoot.isConnected, false);
    host.dispose();
  });
  for (const copy of [false, true]) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createClaimsFilter } = await load('claims-filter');
      const { createTitleQueue, createCopyQueue } = await load('queues');
      const { createStaffShell } = await load('shell');
      const session = createSessionIdentity(); session.accept(staff);
      const claimsFilter = createClaimsFilter({ sessionIdentity: session });
      let context = Object.freeze({ scope: '2', status: 'suggestion', additionalCopyStatus: 'open', activeView: copy ? 'additional-copies' : 'queue' });
      const calls = [], notices = [], grids = [], opened = [];
      const shell = createStaffShell({ root: document, sessionIdentity: session, getContext: () => context,
        settingsScope: () => 'system', operationsScope: () => '2', openRecentTitle() {},
        onViewIntent() {}, onSignOutIntent() {} });
      dom.window.gridjs = { h: () => null, Grid: class {
        constructor(config) {
          let state = { sort: null };
          this.config = { ...config, pipeline: { process: () => Promise.resolve(null) },
            store: { getState: () => state, dispatch: change => { state = change(state); }, subscribe: () => () => {} } };
          grids.push(this);
        }
        render(frame) { this.frame = frame; }
        commit() {
          const container = document.createElement('div'); container.className = 'gridjs-container';
          const table = container.appendChild(document.createElement('table'));
          const body = table.createTBody(), rows = this.config.data;
          for (let index = 0; index < Math.max(1, rows.length); index++) body.insertRow();
          this.config.store.dispatch(state => ({ ...state, status: 3, data: { rows } }));
          this.frame.append(container);
        }
        forceRender() { return this; } destroy() { this.destroyed = true; }
      } };
      const owner = (copy ? createCopyQueue : createTitleQueue)({ root: get(copy ? '#additional-copy-view' : '#queue-view'),
        sessionIdentity: session, claimsFilter, getContext: () => context, announce: message => {
          notices.push(message);
          return shell.announce(message);
        },
        onScopeAccepted() {}, onLibraries() {}, onRefreshed() {}, onRendered() {},
        onOpen: (...args) => opened.push(args), onScopeIntent() {}, onStatusIntent() {},
        recovery: { current: () => null, begin() {}, loaded() {}, acknowledge() {} },
        request: (path, init) => { const pending = deferred(); calls.push({ path, init, pending }); return pending.promise; }
      });
      owner.setStaff(session.preferences());
      const old = owner.refresh();
      context = Object.freeze({ ...context, scope: '3' }); owner.contextChanged(context, { ...context, scope: '2' });
      const current = owner.refresh();
      const id = '9223372036854775807';
      const reply = (call, result) => call.pending.resolve(copy ? result : titleQueuePage(call.init.body, result));
      reply(calls[1], { items: [{ id, title: 'Current', status: copy ? 'open' : 'suggestion' }], scope: '3', status: 'open' });
      assert.equal(await current, true);
      if (!copy) {
        assert.equal(get('#request-grid').getAttribute('aria-busy'), 'true');
        assert.match(get('#app-status').textContent, /Loading authorized requests/);
        grids.at(-1).commit(); await Promise.resolve();
        assert.equal(get('#request-grid').getAttribute('aria-busy'), 'false');
      }
      assert.equal(get('#app-status').textContent, '', 'successful owning load clears its transient feedback');
      shell.announce('A newer save succeeded.', 'success');
      calls[0].pending.resolve({ items: [{ id: '91', title: 'Old', status: 'suggestion' }], scope: '2' }); await old;
      assert.equal(get('#app-status').textContent, 'A newer save succeeded.', 'stale completion cannot clear current feedback');
      assert.equal(owner.find(id).title, 'Current'); assert.equal(owner.find('91'), undefined);
      assert.ok(calls[0].init.signal.aborted);
      owner.markStale('2');
      assert.equal(owner.find(id).title, 'Current', 'unrelated library commits preserve the projection');
      const beforeCommit = owner.refresh();
      owner.markStale('3'); owner.render();
      assert.equal(owner.find(id), undefined, 'known stale rows are retired immediately');
      assert.ok(calls[2].init.signal.aborted);
      calls[2].pending.resolve({ items: [{ id, title: 'Pre-commit', status: copy ? 'open' : 'suggestion' }], scope: '3', status: 'open' });
      assert.equal(await beforeCommit, false);
      assert.equal(owner.find(id), undefined, 'a late pre-commit read cannot restore retired data');
      const failedEntry = owner.refreshOnEntry({ context, previous: 'settings' });
      calls[3].pending.resolve(Promise.reject(Object.assign(new Error('Review unavailable'), { status: 503 })));
      assert.equal(await failedEntry, false);
      assert.equal(owner.find(id), undefined, 'a failed same-scope re-entry keeps data unavailable');
      const retryEntry = owner.refreshOnEntry({ context, previous: 'settings' });
      reply(calls[4], { items: [{ id, title: 'Reviewed', status: copy ? 'open' : 'suggestion' }], scope: '3', status: 'open' });
      assert.equal(await retryEntry, true);
      assert.equal(owner.find(id).title, 'Reviewed');
      const canceledLoading = owner.refresh();
      assert.match(get('#app-status').textContent, /Loading authorized/);
      owner.invalidate();
      const silentRefresh = owner.refresh({ silent: true });
      reply(calls.at(-1), { items: [], scope: '3', status: 'open' });
      assert.equal(await silentRefresh, true);
      calls.at(-2).pending.resolve({ items: [], scope: '3', status: 'open' });
      assert.equal(await canceledLoading, false);
      assert.equal(get('#app-status').textContent, '', 'canceled non-silent load cannot leave a loading message after a silent success');
      const stale = owner.refresh(); owner.dispose();
      calls.at(-1).pending.resolve({ items: [], scope: '3' }); await stale;
      assert.ok(grids.every(grid => grid.destroyed));
      assert.equal(notices.includes('0 authorized requests loaded.'), false, 'disposed read cannot announce');
      const replacement = (copy ? createCopyQueue : createTitleQueue)({ root: get(copy ? '#additional-copy-view' : '#queue-view'),
        sessionIdentity: session, claimsFilter, getContext: () => context, announce() {}, onScopeAccepted() {}, onLibraries() {}, onRefreshed() {}, onRendered() {},
        onOpen() {}, onScopeIntent() {}, onStatusIntent() {}, recovery: { current: () => null, begin() {}, loaded() {}, acknowledge() {} },
        request: async (url, init) => copy ? { items: [], scope: '3', status: 'open' } : titleQueuePage(init.body, { items: [] }) });
      replacement.setStaff(session.preferences()); await replacement.refresh();
      const liveGrid = get(copy ? '#additional-copy-grid' : '#request-grid');
      owner.dispose(); owner.signedOut(); owner.contextChanged({ ...context, scope: '2' }, context);
      assert.equal(get(copy ? '#additional-copy-grid' : '#request-grid'), liveGrid, 'retired lifecycle cannot detach the replacement grid');
      replacement.dispose();
      shell.dispose();
    });
  }
  console.log('Exclusive detail lease and locally owned queue read/disposal/recreation contracts passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
