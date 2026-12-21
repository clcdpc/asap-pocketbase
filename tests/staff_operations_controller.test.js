const assert = require('node:assert/strict');
const { fixture, emailHistoryPage, queuePage } = require('./helpers/staff-controller.cjs');
const sentUtc = '2026-11-01T06:01:00Z';
const settle = async () => { for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve)); };
function controlledTimers(window) {
  let timerId = 0, tick = 0;
  const timers = new Map();
  window.setTimeout = (callback, delay = 0) => {
    const token = ++timerId; timers.set(token, { callback, at: tick + delay }); return token;
  };
  window.clearTimeout = token => timers.delete(token);
  return { advance(milliseconds) {
    tick += milliseconds;
    for (const [token, timer] of [...timers]) {
      if (timer.at <= tick) { timers.delete(token); timer.callback(); }
    }
  } };
}
const actor = id => ({ id, tenantId: `tenant-${id}`, authenticationEmail: `${id}@example.org`,
  organizationId: 1, role: 'super_admin', version: 'v1' });
const organizationCatalog = [
  { id: 1, name: 'System', abbreviation: 'SYS', organizationCodeId: 1, parentOrganizationId: null, isActive: true, lastSyncedUtc: null, version: 'org-1' },
  { id: 2, name: 'Library Two', abbreviation: 'L2', organizationCodeId: 2, parentOrganizationId: 1, isActive: true, lastSyncedUtc: null, version: 'org-2' },
  { id: 3, name: 'Library Three', abbreviation: 'L3', organizationCodeId: 2, parentOrganizationId: 1, isActive: true, lastSyncedUtc: null, version: 'org-3' },
  { id: 4, name: 'Library Four', abbreviation: 'L4', organizationCodeId: 2, parentOrganizationId: 1, isActive: true, lastSyncedUtc: null, version: 'org-4' },
  { id: 20, name: 'Branch Twenty', abbreviation: 'B20', organizationCodeId: 3, parentOrganizationId: 2, isActive: true, lastSyncedUtc: null, version: 'org-20' },
  { id: 22, name: 'Inactive Branch', abbreviation: 'B22', organizationCodeId: 3, parentOrganizationId: 2, isActive: false, lastSyncedUtc: null, version: 'org-22' },
  { id: 21, name: 'Unclassified Reference', abbreviation: null, organizationCodeId: null, parentOrganizationId: 2, isActive: true, lastSyncedUtc: null, version: 'org-21' }
];
function committedOperationResult(path) {
  const url = new URL(path, 'https://localhost');
  if (url.pathname.endsWith('/email-operations/test')) {
    return { code: 'queued', data: { id: '9007199254740993', code: null,
      operationId: url.searchParams.get('operationId'), dispatchDelayed: false, version: 'AAAAAAAAAAE=' } };
  }
  if (url.pathname.endsWith('/retry')) {
    const id = url.pathname.split('/').at(-2);
    return { code: 'queued', data: { id, dispatchDelayed: false, version: 'AAAAAAAAAAI=' } };
  }
  const data = { jobId: 'hangfire-job-1', organizationId: Number(url.searchParams.get('organizationId') || 1) };
  if (url.pathname.endsWith('/workflow/manual-runs')) data.operationId = url.searchParams.get('operationId');
  if (url.searchParams.get('force') === 'true') data.manualRunId = url.searchParams.get('operationId');
  return { code: 'queued', ...data };
}
// These fixtures exercise the generic operation journal. Saved email readiness
// is an independent read, covered with blocked/dirty/mode races in staff_email_test.
async function loadOperationsController(load) {
  const actual = await load('operations-controller');
  return { createOperationsController({ preflight, ...options }) {
    return actual.createOperationsController({ ...options, request: async (path, init) => {
      if (path.includes('/email-operations/test-context')) {
        const organizationId = Number(new URL(path, 'https://localhost').searchParams.get('organizationId'));
        return Promise.resolve({ code: 'ok', data: { organizationId, scopeName: 'Saved fixture',
          fromAddress: 'saved@example.org', recipient: 'primary@example.org', deliveryMode: 'postmark',
          state: 'ready', configurationVersion: 'A'.repeat(64) } });
      }
      if (init?.beforeDispatch) {
        if (preflight) await preflight();
        init.beforeDispatch();
      }
      const result = await options.request(path, init);
      if (path.includes('/workflow/queues')) return queuePage(path, result);
      const url = new URL(path, 'https://localhost');
      const operationId = url.searchParams.get('operationId');
      if (operationId && path.includes('/email-operations/') && result?.data) {
        return { ...result, data: { operationId, ...(init?.method !== 'POST' && { deliveryClass: 'operational_test' }), ...result.data } };
      }
      return url.pathname.endsWith('/email-operations') || url.pathname === '/api/asap/staff/email-operations/search' ? emailHistoryPage({
        libraries: organizationCatalog.filter(item => item.id > 1 && item.organizationCodeId === 2).map(item => ({ id: item.id, name: item.name })), ...result
      }, path) : result;
    } });
  } };
}
(async () => {
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('manual-retry-preflight'));
    const storage = dom.window.sessionStorage, posts = [];
    let pause, release;
    const open = () => {
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
        preflight: () => pause?.(), request: async (path, init) => {
          if (init?.method === 'POST') {
            posts.push(new URL(path, 'https://localhost').searchParams.get('operationId'));
            if (posts.length === 1) throw new Error('Hangfire queued the run but its acknowledgement was lost');
            return committedOperationResult(path);
          }
          return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
        } });
      controller.setStaff(owner);
      controller.activate();
      return controller;
    };
    let controller = open();
    await controller.refresh();
    get('#run-workflow-now').click(); await settle();
    await controller.refresh();
    const key = storage.key(0), original = JSON.parse(storage.getItem(key));
    const entered = new Promise(resolve => {
      pause = () => new Promise(resume => { release = resume; resolve(); });
    });
    get('#operations-outcome button').click(); await entered;
    const retry = JSON.parse(storage.getItem(key));
    storage.removeItem(key);
    const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
    prototype.setItem = function (name, value) {
      if (name === key) throw new Error('Journal storage unavailable');
      return setItem.call(this, name, value);
    };
    try {
      assert.equal(controller.inspectDeparture().blocked, true, 'reload must keep the original command during preflight');
    } finally { prototype.setItem = setItem; }
    assert.equal(controller.inspectDeparture().blocked, false);
    assert.deepEqual(JSON.parse(storage.getItem(key)), retry);
    controller.dispose();
    pause = null;
    controller = open();
    await controller.refresh();
    release(); await settle();
    assert.equal(get('#run-workflow-now').disabled, true);
    get('#operations-outcome button').click(); await settle();
    assert.deepEqual(posts, [original.operationId, original.operationId]);
    assert.equal(get('#run-workflow-now').disabled, false);
    get('#run-workflow-now').click(); await settle();
    assert.equal(posts.length, 3);
    assert.notEqual(posts[2], original.operationId, 'an intentional new run still gets its own ID');
    controller.dispose();
  });

  for (const source of ['history filter', 'exact test', 'same-version eligibility']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('durable-retry-evidence'));
      const storage = dom.window.sessionStorage, writesFail = source !== 'same-version eligibility';
      const testId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      const row = { id: '71', organizationId: 3, deliveryClass: 'operational_test', status: 'failed',
        lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=', organizationVersion: 'AAAAAAAAAAE=' };
      const denied = { ...row, canRetry: false, organizationVersion: 'AAAAAAAAAAI=' };
      const sent = { ...row, status: 'sent', lastErrorCode: null, canRetry: false, sentUtc, deliveryMode: 'postmark',
        version: 'AAAAAAAAAAI=' };
      let listed = row, exact = row, tested = row, posts = 0;
      if (source === 'exact test') {
        const testKey = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.3`;
        storage.setItem(testKey, JSON.stringify({ operationId: testId, id: row.id,
          status: row.status, lastErrorCode: row.lastErrorCode, version: row.version, pending: false }));
      }
      const open = (testScope = '1') => {
        const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
          announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init) => {
            if (init?.method === 'POST') { posts++; throw new Error('Acknowledgement lost'); }
            const url = new URL(path, 'https://localhost');
            if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog };
            if (url.pathname.endsWith('/email-operations/71')) return { code: 'ok', data: tested };
            if (url.pathname.endsWith('/email-operations')) return { items: [url.searchParams.has('reference') ? exact : listed] };
            return { items: [] };
          } });
        controller.setStaff(owner);
        controller.activate({ section: 'email', testScope, runScope: '3', email: { scope: '3' } });
        return controller;
      };
      let controller = open(source === 'exact test' ? '3' : '1');
      await controller.refresh();
      get('[data-email-retry-id="71"]').click(); await settle();
      await controller.refresh();
      const key = Object.keys(storage).find(name => name.startsWith('asap.staff.operation.'));
      const original = JSON.parse(storage.getItem(key)), staleRetry = get('#operations-outcome button');
      const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
      assert.equal(staleRetry?.textContent, 'Retry same operation');
      if (writesFail) prototype.setItem = function (name, value) {
        if (name === key) throw new Error('Journal storage unavailable');
        return setItem.call(this, name, value);
      };
      try {
        if (source === 'exact test') {
          tested = sent;
          await controller.refresh();
        } else {
          listed = writesFail ? sent : denied;
          const status = get('#email-status');
          status.value = listed.status;
          status.dispatchEvent(new dom.window.Event('change')); await settle();
        }
        staleRetry.click(); await settle();
        assert.equal(posts, 1);
        if (writesFail) {
          assert.deepEqual(JSON.parse(storage.getItem(key)), original);
          assert.equal(controller.inspectDeparture().blocked, true, 'the old record cannot stand in for unsaved evidence');
          assert.match(get('#operations-outcome').textContent, /original operation could not be saved/);
        }
      } finally { prototype.setItem = setItem; }
      if (source === 'exact test') {
        storage.setItem(key, JSON.stringify({ ...original, recordId: dom.window.crypto.randomUUID() }));
      }
      assert.equal(controller.inspectDeparture().blocked, false);
      const saved = JSON.parse(storage.getItem(key));
      assert.equal(saved.operationId, original.operationId);
      assert.equal(saved.reviewedEmail.version, writesFail ? sent.version : row.version);
      controller.dispose();
      listed = row;
      controller = open();
      assert.equal(await controller.refresh(), false, 'older evidence cannot restore retry after reload');
      assert.equal(get('#operations-outcome button'), null);
      if (!writesFail) {
        exact = listed = { ...row, organizationVersion: denied.organizationVersion };
        assert.equal(await controller.refresh(), false, 'the same organization version cannot reverse a denial');
        assert.equal(get('#operations-outcome button'), null);
        exact = listed = { ...row, organizationVersion: 'AAAAAAAAAAM=' };
        assert.equal(await controller.refresh(), true);
        assert.equal(get('#operations-outcome button')?.textContent, 'Retry same operation');
      }
      assert.equal(posts, 1);
      controller.dispose();
    });
  }

  for (const scenario of ['history filter', 'exact test lookup', 'reload after journal loss', 'reload while storage is unavailable']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('round-two-review'));
      const storage = dom.window.sessionStorage;
      const testId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      const testKey = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.3`;
      const row = { id: '71', organizationId: 3, deliveryClass: 'operational_test', status: 'failed',
        lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=' };
      const sent = { ...row, status: 'sent', lastErrorCode: null, canRetry: false, deliveryMode: 'postmark', sentUtc,
        version: 'AAAAAAAAAAI=' };
      let visible = row, testRow = row, posts = 0;
      const usesExactTest = scenario === 'exact test lookup';
      if (usesExactTest) storage.setItem(testKey, JSON.stringify({ operationId: testId, id: row.id,
        status: row.status, lastErrorCode: row.lastErrorCode, version: row.version, pending: false }));
      const open = testScope => {
        const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
          announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init) => {
            if (init?.method === 'POST') { posts++; throw new Error('Acknowledgement lost'); }
            const url = new URL(path, 'https://localhost');
            if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog };
            if (url.pathname.endsWith('/email-operations/71')) return { code: 'ok', data: { ...testRow, operationId: testId } };
            if (url.pathname.endsWith('/email-operations')) {
              return { items: [url.searchParams.has('reference') ? row : visible] };
            }
            return { items: [] };
          } });
        controller.setStaff(owner); controller.activate({ section: 'email', testScope, email: { scope: '3' } });
        return controller;
      };
      let controller = open(usesExactTest ? '3' : '1');
      await controller.refresh();
      get('[data-email-retry-id="71"]').click(); await settle();
      await controller.refresh();
      const key = Object.keys(storage).find(name => name.startsWith('asap.staff.operation.'));
      const pending = JSON.parse(storage.getItem(key));
      const retry = get('#operations-outcome button');
      assert.equal(retry?.textContent, 'Retry same operation');
      if (scenario === 'history filter' || usesExactTest) {
        if (usesExactTest) {
          testRow = sent;
          await controller.refresh();
          assert.equal(JSON.parse(storage.getItem(testKey)).version, sent.version);
        } else {
          visible = sent;
          const status = get('#email-status');
          status.value = 'sent'; status.dispatchEvent(new dom.window.Event('change')); await settle();
          assert.match(get('#email-operations-table').textContent, /Provider accepted/);
          assert.equal(JSON.parse(storage.getItem(key)).reviewedEmail.version, sent.version);
          visible = row;
          status.value = ''; status.dispatchEvent(new dom.window.Event('change')); await settle();
        }
        assert.equal(JSON.parse(storage.getItem(key)).reviewedEmail.version, sent.version);
        retry.click(); await settle();
        assert.equal(get('#operations-outcome button'), null);
        controller.dispose(); controller = open('1');
        assert.equal(await controller.refresh(), false);
        assert.equal(get('#operations-outcome button'), null);
        assert.equal(JSON.parse(storage.getItem(key)).operationId, pending.operationId);
      } else {
        storage.removeItem(key);
        const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
        if (scenario === 'reload while storage is unavailable') {
          prototype.setItem = function (name, value) {
            if (name === key) throw new Error('Journal write unavailable');
            return setItem.call(this, name, value);
          };
          try {
            const departure = controller.inspectDeparture();
            assert.equal(departure.blocked, true);
            assert.match(departure.message, /restore session storage/i);
            assert.match(get('#operations-outcome').textContent, /original operation could not be saved/);
          } finally { prototype.setItem = setItem; }
        }
        assert.equal(controller.inspectDeparture().blocked, false);
        assert.deepEqual(JSON.parse(storage.getItem(key)), pending);
        controller.dispose(); controller = open('1'); await controller.refresh();
        assert.equal(get('#operations-outcome button')?.textContent, 'Retry same operation');
        assert.equal(JSON.parse(storage.getItem(key)).operationId, pending.operationId);
      }
      assert.equal(posts, 1);
      controller.dispose();
    });
  }

  for (const outcome of ['receipt write failed', 'response lost', 'replacement after failed write', 'replacement during settlement']) await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('email-retry-settlement'));
    const initial = { id: '71', organizationId: 2, status: 'failed', version: 'AAAAAAAAAAE=',
      canRetry: true, lastErrorCode: 'mail_not_configured' };
    const writeFails = outcome === 'receipt write failed' || outcome === 'replacement after failed write';
    const responseLost = outcome === 'response lost' || outcome === 'replacement during settlement';
    let row = initial, posts = 0;
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init) => {
        if (init?.method === 'POST') {
          posts++;
          row = { ...row, status: 'pending', version: 'AAAAAAAAAAI=', canRetry: false, lastErrorCode: null };
          if (responseLost) throw new Error('Acknowledgement lost');
          return committedOperationResult(path);
        }
        if (path.endsWith('/organizations')) return { data: organizationCatalog };
        return { items: path.includes('/email-operations?') ? [row] : [] };
      } });
    controller.setStaff(owner); controller.activate({ section: 'email', email: { scope: '2' } });
    await controller.refresh();
    const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
    if (writeFails) prototype.setItem = function (name, value) {
      if (name.startsWith('asap.staff.operation.') && typeof JSON.parse(value) === 'string') throw new Error('Write unavailable');
      return setItem.call(this, name, value);
    };
    try {
      get('[data-email-retry-id="71"]').click(); await settle();
      assert.equal(posts, 1);
      assert.equal(get('#run-workflow-now').disabled, true);
      if (writeFails) assert.match(get('#operations-outcome').textContent, /save its receipt/);
    } finally { prototype.setItem = setItem; }
    const storage = dom.window.sessionStorage, key = storage.key(0), original = JSON.parse(storage.getItem(key));
    const other = '15d9c879-4763-459b-9418-600dea935598';
    const precedingReceipts = outcome.startsWith('replacement') ? [other] : [];
    if (responseLost) {
      await controller.refresh();
      const approval = get('#operations-outcome button');
      assert.equal(approval.textContent, 'Acknowledge newer email status');
      row = { ...row, status: 'sent', sentUtc, lastErrorCode: null, version: 'AAAAAAAAAAM=' };
      await controller.refresh(); approval.click();
      assert.equal(get('#run-workflow-now').disabled, true, 'a replaced review cannot settle the journal');
      if (precedingReceipts.length) storage.setItem(key, JSON.stringify(other));
      get('#operations-outcome button').click();
      assert.equal(get('#run-workflow-now').disabled, false);
      assert.deepEqual(JSON.parse(storage.getItem(key)), [...precedingReceipts, { operationId: original.operationId, emailId: row.id,
        submittedVersion: initial.version, observedVersion: row.version, status: 'sent' }]);
    } else {
      if (precedingReceipts.length) storage.setItem(key, JSON.stringify(other));
      await controller.refresh();
      assert.deepEqual(JSON.parse(storage.getItem(key)), precedingReceipts.length ? [...precedingReceipts, original.operationId] : original.operationId);
      assert.equal(get('#run-workflow-now').disabled, false);
    }
    assert.equal(posts, 1, 'settlement never resends the email');
    controller.dispose();
  });
  for (const scenario of ['append', 'failed append', 'Back before acknowledgement', 'Retry after Back', 'Reload after Back',
    'Back with response in flight', 'Back with failed journal write']) await fixture(async ({ load, get, dom }) => {
    const retryAfterBack = ['Retry after Back', 'Reload after Back'].includes(scenario);
    const inFlight = scenario === 'Back with response in flight';
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('pending-replacement'));
    let row = { id: '71', organizationId: 2, status: 'failed', version: 'AAAAAAAAAAE=', canRetry: true, lastErrorCode: 'mail_not_configured' };
    let loseAcknowledgement;
    const lateResponse = inFlight ? new Promise((_, reject) => { loseAcknowledgement = reject; }) : null;
    const posts = [], root = get('#operations-view');
    const options = { sessionIdentity: identity, announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init) => {
      if (init?.method === 'POST') {
        posts.push(path);
        if (path.endsWith('/retry')) {
          if (!retryAfterBack) {
            row = { ...row, status: 'pending', version: 'AAAAAAAAAAI=', canRetry: false, lastErrorCode: null };
          }
          if (inFlight) return lateResponse;
          throw new Error('Acknowledgement lost');
        }
        if (scenario === 'Reload after Back' && posts.length === 2) throw new Error('Replacement acknowledgement lost');
        return committedOperationResult(path);
      }
      if (path.endsWith('/organizations')) return { data: organizationCatalog };
      return { items: path.includes('/email-operations?') ? [row] : [] };
    } };
    const original = createOperationsController({ ...options, root });
    original.setStaff(owner); original.activate({ section: 'email', email: { scope: '2' } });
    await original.refresh();
    get('[data-email-retry-id="71"]').click(); await settle(); await original.refresh();
    const storage = dom.window.sessionStorage, key = storage.key(0);
    const originalId = JSON.parse(storage.getItem(key)).operationId;
    let acknowledge = get('#operations-outcome button');
    assert.equal(acknowledge?.textContent, inFlight ? undefined : retryAfterBack ? 'Retry same operation' : 'Acknowledge newer email status');

    storage.removeItem(key);
    let continueDispatch;
    const paused = new Promise(resolve => { continueDispatch = resolve; });
    const replacement = createOperationsController({ ...options, root: root.cloneNode(true), preflight: () => paused });
    replacement.setStaff(owner); replacement.activate();
    const running = replacement.run('/api/asap/staff/workflow/manual-runs', 'Another workflow run');
    const pending = JSON.parse(storage.getItem(key));
    assert.notEqual(pending.operationId, originalId);
    const assertParked = () => {
      const { deferred, ...current } = JSON.parse(storage.getItem(key));
      assert.deepEqual(current, pending);
      assert.deepEqual(deferred.map(entry => entry.operationId), [originalId]);
    };
    if (inFlight || scenario === 'Back with failed journal write') {
      const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
      if (!inFlight) prototype.setItem = function (name, value) {
        if (name === key && JSON.parse(value).deferred?.length) throw new Error('Journal write unavailable');
        return setItem.call(this, name, value);
      };
      try {
        dom.window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true }));
        await settle();
        if (inFlight) assertParked();
        else {
          assert.deepEqual(JSON.parse(storage.getItem(key)), pending);
          assert.match(get('#operations-outcome').textContent, /original operation could not be saved/);
          assert.equal(original.inspectDeparture().blocked, true);
        }
      } finally { prototype.setItem = setItem; }
      if (!inFlight) {
        await original.refresh();
        assertParked();
        assert.ok(!original.inspectDeparture().blocked);
      }
      continueDispatch(); await running;
      loseAcknowledgement?.(new Error('Late acknowledgement lost')); await settle();
      await original.refresh();
      const restored = JSON.parse(storage.getItem(key));
      assert.equal(restored.operationId, originalId);
      assert.deepEqual(restored.receipts, [pending.operationId]);
      assert.equal(get('#operations-outcome button')?.textContent, 'Acknowledge newer email status');
      assert.equal(posts.length, 2);
      original.dispose(); replacement.dispose();
      return;
    }
    if (retryAfterBack) {
      dom.window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true }));
      await settle();
      assert.equal(get('#operations-outcome button'), null);
      acknowledge.click(); await settle();
      assert.equal(posts.length, 1);
      assert.match(get('#operations-outcome').textContent, /Email retry 71/);
      assertParked();
      let reviewing = original;
      if (scenario === 'Reload after Back') {
        original.dispose();
        reviewing = createOperationsController({ ...options, root });
        reviewing.setStaff(owner); reviewing.activate({ section: 'email', email: { scope: '2' } });
        await reviewing.refresh();
        assert.match(get('#operations-outcome').textContent, /Another workflow run/);
      }
      continueDispatch(); await running;
      if (scenario === 'Reload after Back') {
        await reviewing.refresh();
        const replacementRetry = get('#operations-outcome button');
        assert.equal(replacementRetry?.textContent, 'Retry same operation');
        replacementRetry.click(); await settle();
        assert.equal(posts[2], posts[1], 'the replacement replay retains its original request');
      }
      await reviewing.refresh();
      const retry = get('#operations-outcome button');
      assert.equal(retry?.textContent, 'Retry same operation');
      retry.click(); await settle();
      assert.equal(posts.length, scenario === 'Reload after Back' ? 4 : 3);
      const restored = JSON.parse(storage.getItem(key));
      assert.equal(restored.operationId, originalId);
      assert.deepEqual(restored.receipts, [pending.operationId]);
      assert.equal(restored.deferred, undefined);
      reviewing.dispose(); replacement.dispose();
      return;
    }
    if (scenario === 'Back before acknowledgement') {
      dom.window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true }));
      await settle();
      acknowledge = get('#operations-outcome button');
      assert.equal(acknowledge?.textContent, 'Acknowledge newer email status');
      assertParked();
    }
    const denyAppend = scenario === 'failed append';
    const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
    if (denyAppend) prototype.setItem = function (name, value) {
      if (name === key && JSON.parse(value).receipts?.length) throw new Error('Receipt write unavailable');
      return setItem.call(this, name, value);
    };
    try {
      acknowledge.click();
      if (denyAppend) {
        assert.deepEqual(JSON.parse(storage.getItem(key)), pending);
        assert.match(get('#operations-outcome').textContent, /save its receipt/);
      }
    } finally { prototype.setItem = setItem; }
    if (denyAppend) await original.refresh();
    const review = { operationId: originalId, emailId: '71', submittedVersion: 'AAAAAAAAAAE=', observedVersion: 'AAAAAAAAAAI=', status: 'pending' };
    assert.deepEqual(JSON.parse(storage.getItem(key)), { ...pending, receipts: [review] });
    assert.equal(get('#run-workflow-now').disabled, true, 'the replacement still owns the journal');
    continueDispatch(); await running;
    assert.equal(posts.length, 2, 'appending a receipt preserves the replacement dispatch fence');
    assert.deepEqual(JSON.parse(storage.getItem(key)), [review, pending.operationId]);
    original.dispose(); replacement.dispose();
  });
  for (const fault of ['stale click', 'failed receipt write', 'competing review after failed write',
    'visible queue', 'exact queue', 'scoped history', 'catalog', 'visible contradictory suppression', 'exact contradictory suppression']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('round-one-review'));
      const row = { id: '71', organizationId: 3, status: 'failed', lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=' };
      const sent = { ...row, status: 'sent', lastErrorCode: null, canRetry: false, deliveryMode: 'postmark', sentUtc, version: 'AAAAAAAAAAI=' };
      const timeout = { ...row, status: 'failed', lastErrorCode: 'provider_timeout', canRetry: false, version: sent.version };
      const suppressed = { ...row, suppressionReason: 'recipient_domain_not_allowed' };
      const root = get('#operations-view');
      let posts = 0, visible = row, exact = row, unavailable = '';
      const options = { sessionIdentity: identity, announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
        request: async (path, init) => {
          if (init?.method === 'POST') { posts++; throw new Error('Acknowledgement lost'); }
          if (path.endsWith('/organizations')) return { data: unavailable === 'catalog' ? {} : organizationCatalog };
          const url = new URL(path, 'https://localhost');
          if (url.pathname.endsWith('/queues')) {
            const scoped = url.searchParams.has('organizationId');
            if (unavailable === (scoped ? 'exact queue' : 'visible queue')) throw new Error('Queue unavailable');
          }
          if (url.pathname.endsWith('/email-operations')) {
            if (url.searchParams.has('reference')) return { items: [exact] };
            if (url.searchParams.has('organizationId')) {
              if (unavailable === 'scoped history') throw new Error('Scoped history unavailable');
              return { items: [] };
            }
            return { items: visible ? [visible] : [] };
          }
          return { items: [] };
        } };
      const open = root => {
        const controller = createOperationsController({ ...options, root });
        controller.setStaff(owner); controller.activate({ section: 'email', email: { scope: 'all' } });
        return controller;
      };
      const controller = open(root);
      const storage = dom.window.sessionStorage;
      const approval = () => get('#operations-outcome button');
      if (fault === 'visible contradictory suppression') {
        visible = suppressed;
        assert.equal(await controller.refresh(), false);
        assert.equal(get('[data-email-retry-id="71"]'), null);
        assert.equal(posts, 0);
        controller.dispose();
        return;
      }
      await controller.refresh();
      get('[data-email-retry-id="71"]').click(); await settle();
      const key = storage.key(0), originalId = JSON.parse(storage.getItem(key)).operationId;
      visible = null;
      if (fault === 'exact contradictory suppression') {
        exact = suppressed;
        assert.equal(await controller.refresh(), false);
      } else if (['visible queue', 'exact queue', 'scoped history', 'catalog'].includes(fault)) {
        await controller.refresh();
        const retry = approval();
        assert.equal(retry?.textContent, 'Retry same operation');
        if (fault === 'visible queue' || fault === 'catalog') visible = sent;
        else exact = sent;
        unavailable = fault;
        assert.equal(await controller.refresh(), false);
        assert.equal(JSON.parse(storage.getItem(key)).reviewedEmail.version, sent.version);
        unavailable = ''; visible = null; exact = row;
        assert.equal(await controller.refresh(), false);
        retry.click(); await settle();
      } else {
        exact = sent;
        const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
        const denyWrite = predicate => {
          prototype.setItem = function (name, value) {
            if (name === key && predicate(JSON.parse(value))) throw new Error('Storage write unavailable');
            return setItem.call(this, name, value);
          };
        };
        let acknowledge;
        try {
          if (fault === 'competing review after failed write') {
            denyWrite(value => value.reviewedEmail?.status === 'sent');
            assert.equal(await controller.refresh(), false);
          } else {
            assert.equal(await controller.refresh(), true);
            acknowledge = approval();
            assert.equal(acknowledge?.textContent, 'Acknowledge newer email status');
            if (fault === 'failed receipt write') {
              denyWrite(Array.isArray);
              acknowledge.click();
              assert.match(get('#operations-outcome').textContent, /save its receipt/);
            }
          }
        } finally { prototype.setItem = setItem; }
        const other = open(root.cloneNode(true));
        exact = timeout;
        assert.equal(await other.refresh(), fault === 'competing review after failed write');
        if (fault === 'stale click') acknowledge.click();
        else {
          exact = sent;
          assert.equal(await controller.refresh(), false);
        }
        assert.equal(JSON.parse(storage.getItem(key)).reviewedEmail.conflict, true);
        other.dispose();
      }
      assert.equal(approval(), null);
      assert.equal(JSON.parse(storage.getItem(key)).operationId, originalId);
      assert.equal(posts, 1);
      controller.dispose();
    });
  }
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('marker-owner'));
    let posts = 0;
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init) => {
        if (init?.method === 'POST') { posts++; throw new Error('Acknowledgement lost'); }
        return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
      } });
    controller.setStaff(owner); controller.activate();
    await controller.run('/api/asap/staff/workflow/manual-runs', 'Workflow run');
    const storage = dom.window.sessionStorage, key = storage.key(0), original = JSON.parse(storage.getItem(key));
    const other = '15d9c879-4763-459b-9418-600dea935598';
    const back = async marker => {
      storage.setItem(key, JSON.stringify(marker));
      dom.window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true }));
      await settle();
    };
    await back(other);
    assert.equal(get('#run-workflow-now').disabled, true);
    assert.match(get('#operations-outcome').textContent, /outcome is unconfirmed/);
    await back([original.operationId, other]);
    assert.equal(get('#run-workflow-now').disabled, false, 'Back finds the original receipt after subsequent commands');
    assert.equal(posts, 1);
    controller.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('full-storage'));
    const storage = dom.window.sessionStorage, filler = 'fixture-filler';
    let posted;
    const options = { root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (pathname, init = {}) => {
        if (init.method === 'POST') {
          assert.equal(posted, undefined, 'reload must not send another POST');
          posted = new URL(pathname, 'https://localhost').searchParams.get('operationId');
          let low = 0, high = 5_000_000;
          while (low < high) {
            const size = Math.ceil((low + high) / 2);
            try { storage.setItem(filler, 'x'.repeat(size)); low = size; }
            catch (error) { assert.equal(error.name, 'QuotaExceededError'); high = size - 1; }
          }
          assert.throws(() => storage.setItem('another-key', 'x'), { name: 'QuotaExceededError' });
          return committedOperationResult(pathname);
        }
        return pathname.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
      } };
    const open = () => {
      const controller = createOperationsController(options);
      controller.setStaff(owner); controller.activate();
      return controller;
    };
    let controller = open();
    await controller.run('/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Weekly summary');
    const key = Object.keys(storage).find(key => key.startsWith('asap.staff.operation.'));
    assert.equal(JSON.parse(storage.getItem(key)), posted);
    controller.dispose();
    controller = open(); await controller.refresh();
    assert.equal(get('#operations-outcome button'), null);
    assert.equal(get('#run-weekly-now').disabled, false);
    controller.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity'), { loadStaffSession } = await load('http');
    const { createOperationsController } = await load('operations-controller');
    const identity = createSessionIdentity(), owner = identity.accept(actor('preflight-503'));
    let unavailable = false, posts = 0;
    global.fetch = async (path, init) => {
      if (path === '/api/asap/staff/session') {
        return unavailable ? Response.json({}, { status: 503 }) : Response.json({
          authenticated: true, accessAllowed: true, staff: owner, antiforgeryToken: 'fixture' });
      }
      if (init.method === 'POST') { posts++; return Response.json({}, { status: 503 }); }
      throw new Error('Unexpected read');
    };
    await loadStaffSession();
    const receipts = [];
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt: message => receipts.push(message), clearReceipt() {} });
    controller.setStaff(owner); controller.activate();
    unavailable = true;
    await controller.run('/api/asap/staff/workflow/manual-runs', 'Workflow run');
    assert.equal(posts, 0);
    assert.deepEqual(receipts, []);
    assert.equal(get('#run-workflow-now').disabled, false);
    const key = Object.keys(dom.window.sessionStorage).find(key => key.startsWith('asap.staff.operation.'));
    assert.equal(typeof JSON.parse(dom.window.sessionStorage.getItem(key)), 'string');
    unavailable = false;
    await controller.run('/api/asap/staff/workflow/manual-runs', 'Workflow run');
    assert.equal(posts, 1);
    assert.match(receipts[0], /outcome is unconfirmed/);
    assert.equal(get('#run-workflow-now').disabled, true);
    controller.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('manual-review'));
    let fault = '', posts = [];
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        const url = new URL(path, 'https://localhost'), exact = url.searchParams.get('organizationId') === '3';
        if (url.pathname === '/api/asap/staff/email-operations/search' && init.method === 'POST') {
          assert.deepEqual(init.body, { search: 'changed' });
          return { items: fault === 'wrong search' ? [{
            id: '71', organizationId: 1, lastErrorCode: null, suppressionReason: null, detailLabels: ['changed'] }] : [] };
        }
        if (init.method === 'POST') { posts.push(url); throw new Error('Acknowledgement lost'); }
        if (url.pathname.endsWith('/organizations')) return fault === 'catalog' ? { data: {} } : { data: organizationCatalog };
        if (url.pathname.endsWith('/queues') && fault === (exact ? 'exact queue' : 'visible queue')) {
          return { items: [], scopeOrganizationId: 2 };
        }
        if (url.pathname.endsWith('/queues') && fault === 'queue row') return { items: [{ scopeOrganizationId: 2 }] };
        if (url.pathname.endsWith('/email-operations') && exact && fault === 'exact history row') {
          return { items: [{ id: '71', organizationId: 1 }] };
        }
        if (url.pathname.endsWith('/email-operations') && url.searchParams.get('scope') === 'system') {
          if (fault === 'malformed retry flag') return { items: [{ id: '71', status: 'failed',
            lastErrorCode: 'mail_not_configured', version: 'AAAAAAAAAAE=', canRetry: 'false' }] };
          if (fault === 'reversed history') return { items: [{ id: '71', createdUtc: '2026-11-01T00:00:00Z' },
            { id: '72', createdUtc: '2026-11-02T00:00:00Z' }] };
          if (fault === 'impossible created date') return { items: [{ id: '71', createdUtc: '2026-02-30T06:01:00Z' }] };
          if (fault === 'contradictory history labels') return { items: [{ id: '71', typeLabel: 'Operational test',
            lastErrorCode: 'pre_send_cancelled', detailLabel: 'Provider accepted' }] };
        }
        return { items: [] };
      } });
    controller.setStaff(owner); controller.activate({ section: 'workflow', runScope: '3' });
    await controller.refresh();
    await controller.run('/api/asap/staff/workflow/manual-runs', 'Workflow run');
    const storage = dom.window.sessionStorage, key = storage.key(0), saved = storage.getItem(key);
    assert.equal(posts[0].pathname, '/api/asap/staff/workflow/manual-runs');
    assert.equal(posts[0].searchParams.get('operationId'), JSON.parse(saved).operationId);
    controller.activate({ section: 'email', runScope: 'all', email: { scope: 'system' } });
    const retry = () => get('#operations-outcome button');
    for (const malformed of ['visible queue', 'exact queue', 'queue row', 'catalog', 'exact history row',
      'reversed history', 'impossible created date', 'contradictory history labels', 'malformed retry flag']) {
      fault = ''; assert.equal(await controller.refresh(), true);
      const approved = retry(); assert.ok(approved);
      fault = malformed;
      assert.equal(await controller.refresh(), false, malformed);
      assert.equal(retry(), null);
      if (fault === 'catalog') assert.equal(get('#operations-scope option[value="3"]'), null);
      approved.click(); await settle();
      assert.equal(posts.length, 1);
      assert.equal(storage.getItem(key), saved);
    }
    fault = ''; await controller.refresh();
    const previous = retry();
    get('#email-search').value = 'changed';
    get('#email-search').dispatchEvent(new dom.window.Event('input'));
    previous.click(); await settle();
    assert.equal(retry(), null); assert.equal(posts.length, 1);
    fault = 'wrong search';
    assert.equal(await controller.refresh(), false);
    assert.equal(retry(), null);
    fault = '';
    await controller.refresh(); retry().click(); await settle();
    assert.deepEqual(posts.map(url => url.href), [posts[0].href, posts[0].href]);
    controller.dispose();
  });
  for (const scenario of ['captured history unavailable', 'date edit during captured review', 'catalog removal during captured review',
    'catalog removal during queue load', 'wrong history scope', 'malformed history page']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('captured-review'));
      const paths = [];
      let posts = 0, exactHistory, queueWait, queueName = 'Previous queue';
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
        request: async (path, init = {}) => {
          if (init.method === 'POST') { posts++; throw new Error('Acknowledgement lost'); }
          paths.push(path);
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          if (path.includes('/workflow/queues')) {
            if (queueWait) await queueWait;
            return { items: [{ queueName, cycleMaxId: null }] };
          }
          if (path.endsWith('/email-operations?organizationId=3')) return await exactHistory() || { items: [] };
          return { items: [] };
        } });
      controller.setStaff(owner);
      controller.activate({ section: 'workflow', runScope: '3', email: { scope: '2' } });
      await controller.refresh();
      await controller.run('/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Weekly summary');
      const retry = () => get('#operations-outcome button');
      if (['captured history unavailable', 'wrong history scope', 'malformed history page'].includes(scenario)) {
        paths.length = 0;
        exactHistory = async () => {
          if (scenario === 'wrong history scope') return { items: [], scope: '2' };
          if (scenario === 'malformed history page') return { items: [], page: 2 };
          throw new Error('Library 3 history unavailable');
        };
        assert.equal(await controller.refresh(), false);
        assert.equal(retry(), null);
        assert.ok(paths.some(path => path.includes('/email-operations?scope=2')));
        assert.ok(paths.includes('/api/asap/staff/email-operations?organizationId=3'));
        assert.equal(paths.filter(path => path.includes('/workflow/queues')).length, 1);
        exactHistory = async () => {};
        assert.equal(await controller.refresh(), true);
        assert.equal(retry()?.textContent, 'Retry same operation');
      } else if (scenario === 'catalog removal during queue load') {
        controller.activate({ section: 'workflow', runScope: 'all', email: { scope: '2' } });
        let release;
        queueWait = new Promise(resolve => { release = resolve; });
        const review = controller.refresh();
        await settle();
        controller.setLibraries([{ id: 2, name: 'Library Two' }]);
        release();
        assert.equal(await review, true);
        assert.equal(retry(), null);
        assert.deepEqual([...get('#operations-scope').options].map(option => option.value), ['all', '2']);
      } else {
        controller.activate({ section: 'email', runScope: 'all', email: { scope: '2' } });
        let release;
        exactHistory = () => new Promise(resolve => { release = resolve; });
        queueName = 'Current queue';
        const review = controller.refresh();
        await settle();
        assert.equal(typeof release, 'function');
        if (scenario === 'catalog removal during captured review') {
          controller.setLibraries([{ id: 2, name: 'Library Two' }]);
        } else {
          const input = get('#email-from');
          Object.defineProperty(input, 'validity', { get: () => ({ badInput: true }) });
          input.dispatchEvent(new dom.window.Event('change'));
        }
        get('#operations-workflow-tab').click();
        release();
        assert.equal(await review, false);
        assert.equal(retry(), null);
        assert.match(get('#queue-progress-table').textContent, /Current queue/);
        if (scenario === 'date edit during captured review') assert.match(get('#email-history-status').textContent, /Choose valid Created dates/);
      }
      assert.equal(posts, 1);
      controller.dispose();
    });
  }

  for (const scenario of ['library row', 'system row', 'legacy all-library record']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('row-retry'));
      const organizationId = scenario === 'system row' ? 1 : 3;
      const row = { id: '71', organizationId, status: 'failed', deliveryClass: 'business_event',
        lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=' };
      let active = true, posts = 0, exactRow = row, filtered = false, laterRow = null, visibleRow = row;
      let failQueue = false;
      const paths = [], receipts = [];
      let holdPreflight = false, releasePreflight;
      const options = { root: get('#operations-view'), sessionIdentity: identity, announce() {}, onScopeChange() {},
        preflight: () => holdPreflight && new Promise(resolve => { releasePreflight = resolve; }),
        onReceipt: message => receipts.push(message), clearReceipt() {}, request: async (path, init = {}) => {
          paths.push(path);
          if (init.method === 'POST') {
            posts++; throw new Error('Acknowledgement lost');
          }
          if (path.endsWith('/organizations')) return { data: organizationCatalog.filter(item => item.id !== 3 || active) };
          if (path.includes('/workflow/queues') && failQueue) throw new Error('Queue unavailable');
          if (path.includes('reference=71')) return { items: exactRow ? [exactRow] : [] };
          if (laterRow && path.includes('/email-operations?organizationId=')) return { items: [laterRow] };
          return { items: path.includes('/email-operations') && !filtered ? [visibleRow] : [] };
        } };
      const open = () => {
        const controller = createOperationsController(options);
        controller.setStaff(owner); controller.activate({ section: 'email', runScope: 'all', email: { scope: 'all' } });
        return controller;
      };
      let controller = open();
      await controller.refresh();
      if (scenario === 'library row') {
        const previousButton = get('[data-email-retry-id="71"]');
        active = false; failQueue = true;
        assert.equal(await controller.refresh(), false);
        assert.equal(get('[data-email-retry-id="71"]'), null);
        previousButton.click(); await settle();
        assert.equal(posts, 0);
        active = true; failQueue = false;
        await controller.refresh();
        holdPreflight = true;
        get('[data-email-retry-id="71"]').click(); await settle();
        controller.setLibraries([{ id: 2, name: 'Library Two' }]);
        controller.setLibraries(organizationCatalog.filter(item => item.organizationCodeId === 2 && item.isActive));
        releasePreflight(); await settle();
        assert.equal(posts, 0, 'restoring a library during preflight cannot revive its in-flight retry');
        assert.equal(receipts.length, 0, 'cancellation before dispatch has a known outcome');
        assert.equal(get('#operations-outcome').hidden, true);
        assert.equal(get('[data-email-retry-id="71"]'), null, 'restoration needs fresh history before another click');
        const key = Object.keys(dom.window.sessionStorage).find(key => key.startsWith('asap.staff.operation.'));
        assert.equal(typeof JSON.parse(dom.window.sessionStorage.getItem(key)), 'string');
        holdPreflight = false;
        await controller.refresh();
      }
      get('[data-email-retry-id="71"]').click(); await settle();
      const storage = dom.window.sessionStorage, key = Object.keys(storage).find(key => key.startsWith('asap.staff.operation.'));
      const saved = JSON.parse(storage.getItem(key));
      assert.equal(saved.scope, organizationId === 1 ? 'system' : '3');
      controller.dispose();
      if (scenario === 'legacy all-library record') storage.setItem(key, JSON.stringify({ ...saved, scope: 'all' }));
      controller = open();
      if (organizationId !== 1) {
        active = false;
        await controller.refresh();
        assert.equal(get('#operations-outcome button'), null);
        active = true;
      }
      paths.length = 0;
      filtered = true;
      assert.equal(await controller.refresh(), true);
      assert.ok(paths.includes(`/api/asap/staff/email-operations?organizationId=${organizationId}`));
      assert.ok(paths.includes(`/api/asap/staff/email-operations?scope=${scenario === 'legacy all-library record' ? 'all' : saved.scope}&reference=71`));
      assert.equal(get('#operations-outcome button')?.textContent, 'Retry same operation');
      const recorded = storage.getItem(key);
      const originalCommand = JSON.parse(recorded);
      const assertRetained = () => {
        const { reviewedEmail, ...stored } = JSON.parse(storage.getItem(key));
        const { reviewedEmail: initialReview, ...captured } = originalCommand;
        assert.deepEqual(stored, captured);
      };
      const approved = get('#operations-outcome button');
      if (scenario === 'library row') {
        controller.activate({ section: 'email', runScope: 'all', email: { scope: '3' } });
        visibleRow = { ...row, status: 'sent', sentUtc, lastErrorCode: null, deliveryMode: 'postmark', canRetry: false, version: 'AAAAAAAAAAI=' };
        filtered = false;
        await controller.refresh();
        assert.match(get('#email-operations-table').textContent, /Provider accepted/);
        assert.match(get('#operations-outcome').textContent, /Email 71 is sent/);
        assert.equal(get('#operations-outcome button')?.textContent, 'Acknowledge newer email status');
        approved.click(); await settle();
        assert.equal(posts, 1);
        assertRetained();
        controller.activate({ section: 'email', runScope: 'all', email: { scope: 'all' } });
        filtered = true;
      }
      laterRow = { ...row, status: 'sent', sentUtc, deliveryMode: 'postmark', lastErrorCode: 'provider_timeout',
        canRetry: false, version: 'AAAAAAAAAAI=' };
      assert.equal(await controller.refresh(), false, 'a sent history row cannot also report a provider failure');
      assert.equal(get('#operations-outcome button'), null);
      assertRetained();
      laterRow.lastErrorCode = null;
      await controller.refresh();
      assert.equal(get('#operations-outcome button')?.textContent, 'Acknowledge newer email status', 'the later scoped page saw the original row advance');
      assert.match(get('#operations-outcome').textContent, /Email 71 is sent/);
      approved.click(); await settle();
      assert.equal(posts, 1);
      assertRetained();
      if (scenario === 'library row') {
        exactRow = { ...row, status: 'failed', canRetry: false, lastErrorCode: 'provider_timeout', version: laterRow.version };
        const beforeConflict = get('#operations-outcome button');
        assert.equal(await controller.refresh(), false, 'matching row versions cannot disagree about delivery');
        assert.equal(get('#operations-outcome button'), null);
        beforeConflict.click();
        assertRetained();

        exactRow = { ...laterRow, version: 'AAAAAAAAAAM=' };
        laterRow = { ...row, status: 'pending', lastErrorCode: null, canRetry: false, version: 'AAAAAAAAAAI=' };
        assert.equal(await controller.refresh(), true);
        assert.match(get('#operations-outcome').textContent, /Email 71 is sent/);
        assert.equal(get('#operations-outcome button')?.textContent, 'Acknowledge newer email status');
        assertRetained();
      }
      laterRow = null;
      const staleAcknowledgement = get('#operations-outcome button');
      const lastReviewed = JSON.parse(storage.getItem(key)).reviewedEmail;
      controller.dispose(); controller = open();
      exactRow = row;
      assert.equal(await controller.refresh(), false, 'an older read after reload cannot revive retry approval');
      assert.equal(get('#operations-outcome button'), null);
      staleAcknowledgement.click();
      assertRetained();
      assert.equal(posts, 1);
      exactRow = { ...row, status: 'failed', lastErrorCode: 'provider_timeout', canRetry: false, version: lastReviewed.version };
      assert.equal(await controller.refresh(), false, 'a conflicting read after reload cannot authorize acknowledgement');
      assert.equal(get('#operations-outcome button'), null);
      assert.equal(JSON.parse(storage.getItem(key)).reviewedEmail.conflict, true);
      assertRetained();
      assert.equal(posts, 1);

      exactRow = { ...row, lastErrorCode: 'provider_timeout', canRetry: true };
      assert.equal(await controller.refresh(), false, 'an ambiguous provider result contradicts retry certification');
      assert.equal(get('#operations-outcome button'), null);
      assertRetained();
      assert.equal(posts, 1);
      for (const observed of [null, { ...row, status: 'sent', sentUtc, deliveryMode: 'postmark', lastErrorCode: null,
        canRetry: false, version: 'AAAAAAAAAAQ=' },
        { ...row, version: 'AAAAAAAAAAU=' }]) {
        const prior = get('#operations-outcome button');
        exactRow = observed;
        await controller.refresh();
        assert.equal(get('#operations-outcome button')?.textContent, observed ? 'Acknowledge newer email status' : undefined);
        assert.match(get('#operations-outcome').textContent, /outcome is unconfirmed/);
        assert.match(get('#operations-outcome').textContent, observed ? new RegExp('Email 71 is ' + observed.status) : /row was unavailable/);
        prior?.click(); await settle();
        assert.equal(posts, 1);
        assertRetained();
      }
      assert.equal(posts, 1);
      controller.dispose();
      const malformed = JSON.stringify({ ...JSON.parse(recorded), body: { version: 'broken-version' } });
      storage.setItem(key, malformed);
      exactRow = { ...row, version: 'broken-version' };
      controller = open();
      await controller.refresh();
      assert.equal(get('#operations-outcome button'), null, 'matching malformed versions cannot authorize retry');
      assert.equal(get('#run-workflow-now').disabled, true);
      assert.equal(storage.getItem(key), malformed);
      assert.equal(posts, 1);
      controller.dispose();
    });
  }

  for (const initiallyInvalid of [true, false]) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('retry-history'));
      let holdQueue = false, holdHistory = false, releaseQueue, releaseHistory, posts = 0;
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
        request: async (path, init = {}) => {
          if (init.method === 'POST') { posts++; throw new Error('Acknowledgement lost'); }
          if (holdQueue && path.includes('/workflow/queues')) await new Promise(resolve => { releaseQueue = resolve; });
          if (holdHistory && path.includes('/email-operations?')) await new Promise(resolve => { releaseHistory = resolve; });
          return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
        } });
      controller.setStaff(owner);
      controller.activate({ section: 'workflow', email: { scope: 'all', from: '2026-11-01' } });
      await controller.refresh();
      await controller.run('/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Weekly summary');
      get('[data-operations-section="email"]').click();
      const input = get('#email-from'), retry = () => get('#operations-outcome button');
      let badInput = initiallyInvalid;
      Object.defineProperty(input, 'validity', { get: () => ({ badInput }) });
      if (badInput) {
        input.value = '';
        input.dispatchEvent(new dom.window.Event('change'));
      }
      holdQueue = true;
      const review = controller.refresh();
      await settle();
      holdHistory = true;
      badInput = false;
      input.value = '2026-11-01';
      input.dispatchEvent(new dom.window.Event('change'));
      await settle();
      assert.equal(typeof releaseHistory, 'function');
      releaseQueue();
      await review;
      assert.equal(retry(), null, 'a pending replacement history read cannot authorize retry');
      releaseHistory();
      await settle();
      assert.equal(retry(), null, 'editing the filter cannot finish the explicit review');
      holdHistory = holdQueue = false;
      assert.equal(await controller.refresh(), true);
      assert.equal(retry()?.textContent, 'Retry same operation');
      const current = organizationCatalog.filter(item => item.isActive && item.organizationCodeId === 2);
      controller.setLibraries([...current].reverse().map(item => ({ ...item, name: item.name + ' renamed' })));
      assert.ok(retry(), 'renaming or reordering libraries preserves an aggregate review');
      for (const changed of [current.slice(1), [...current, { id: 99, name: 'New library' }]]) {
        const previous = retry();
        controller.setLibraries(changed);
        previous.click(); await settle();
        assert.equal(retry(), null);
        assert.equal(posts, 1);
        assert.equal(await controller.refresh(), true);
        assert.ok(retry());
      }
      assert.equal(posts, 1);
      controller.dispose();
    });
  }

  for (const scope of ['all', '3']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('weekly-gestures'));
      const posts = [], receipts = [];
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, clearReceipt() {}, onReceipt: message => receipts.push(message),
        request: async (path, init = {}) => {
          if (init.method === 'POST') { posts.push(path); return committedOperationResult(path); }
          return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
        } });
      controller.setStaff(owner); controller.activate(); await controller.refresh();
      get('#operations-scope').value = scope;
      get('#operations-scope').dispatchEvent(new dom.window.Event('change')); await settle();
      const run = get('#run-weekly-now');
      assert.equal(get('#force-weekly-now'), null);
      assert.equal(run.textContent.trim(), 'Run weekly summary');
      const click = detail => run.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail }));
      click(1);
      assert.equal(run.disabled, true, 'the journal locks synchronously before the POST');
      await settle();
      assert.equal(run.disabled, false, 'the first acknowledgement has already completed');
      click(2); await settle();
      assert.equal(posts.length, 1, 'the second click of the same native double-click is not another deliberate run');
      for (const key of ['Enter', ' ']) {
        const repeat = new dom.window.KeyboardEvent('keydown', { key, repeat: true, bubbles: true, cancelable: true });
        run.dispatchEvent(repeat);
        assert.equal(repeat.defaultPrevented, true, 'held activation keys cannot synthesize fresh clicks after a fast acknowledgement');
        const deliberate = new dom.window.KeyboardEvent('keydown', { key, repeat: false, bubbles: true, cancelable: true });
        run.dispatchEvent(deliberate);
        assert.equal(deliberate.defaultPrevented, false, 'a new key gesture keeps native button activation');
      }
      click(1); await settle();
      // Keyboard/accessibility activation has click detail zero and remains a
      // deliberate gesture; native key synthesis itself is covered by Chromium.
      click(0); await settle();
      assert.equal(posts.length, 3);
      const urls = posts.map(path => new URL(path, 'https://localhost'));
      assert.ok(urls.every(url => url.searchParams.get('force') === 'true'));
      assert.ok(urls.every(url => url.searchParams.get('organizationId') === (scope === 'all' ? null : scope)));
      assert.equal(new Set(urls.map(url => url.searchParams.get('operationId'))).size, 3,
        'each subsequent deliberate gesture owns a fresh durable identity');
      assert.ok(receipts.every(message => /Weekly summary Run .* queued\./.test(message)));
      assert.ok(receipts.every(message => !/forced|sent|delivered/i.test(message)));
      controller.dispose();
    });
  }

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('weekly-lost-ack'));
    const posts = [];
    let rejectFirst;
    const options = { root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
      request: async (path, init = {}) => {
        if (init.method === 'POST') {
          posts.push(path);
          if (posts.length === 1) return new Promise((resolve, reject) => { rejectFirst = reject; });
          return committedOperationResult(path);
        }
        return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
      } };
    const first = createOperationsController(options);
    first.setStaff(owner); first.activate(); await first.refresh();
    get('#operations-scope').value = '3';
    get('#operations-scope').dispatchEvent(new dom.window.Event('change')); await settle();
    get('#run-weekly-now').click(); get('#run-weekly-now').click();
    assert.equal(posts.length, 1, 'pending repeated activation sends one request');
    assert.equal(get('#operations-scope').disabled, true);
    assert.equal(get('#send-test-email').disabled, true);
    rejectFirst(new Error('Acknowledgement lost')); await settle();
    assert.equal(get('#run-weekly-now').disabled, true);
    assert.equal(get('#operations-outcome button'), null, 'uncertain retry waits for explicit review');
    const storageKey = `asap.staff.operation.${owner.tenantId}.${owner.id}.${encodeURIComponent(identity.actor().key)}`;
    const original = JSON.parse(dom.window.sessionStorage.getItem(storageKey));
    first.dispose();
    const restored = createOperationsController(options);
    restored.setStaff(owner); restored.activate(); await restored.refresh();
    assert.equal(posts.length, 1, 'reload and refresh are read-only');
    assert.equal(get('#operations-scope').value, 'all', 'visible scope does not replace the captured retry scope');
    get('#operations-outcome button').click(); await settle();
    assert.equal(posts.length, 2);
    assert.equal(posts[1], posts[0], 'retry keeps the exact original UUID, forced path and library scope');
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(storageKey)), original.operationId);
    get('#run-weekly-now').click(); await settle();
    assert.equal(posts.length, 3);
    const next = new URL(posts[2], 'https://localhost');
    assert.notEqual(next.searchParams.get('operationId'), original.operationId);
    assert.equal(next.searchParams.get('organizationId'), null, 'new work uses the currently selected scope');
    restored.dispose();
  });

  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const session = createSessionIdentity();
    const owner = session.accept(actor('read-dto'));
    const timestamp = '2026-03-08T07:01:00.1234567Z';
    const invalid = '<img src=x onerror="throw Error(1)">';
    // Parse the actual wire shape before rendering so opaque SQL identities never
    // pass through JavaScript numeric literals or Number conversion.
    const queues = JSON.parse(`{"items":[
      {"queueName":"Active","cycleMaxId":"9007199254740995","lastItemId":"9007199254740993","lastOutcomeItemId":"9223372036854775807","lastCreatedUtc":"${timestamp}","updatedUtc":"${timestamp}"},
      {"queueName":"Empty","cycleMaxId":"0","lastItemId":"0","lastCreatedUtc":"${timestamp}","updatedUtc":null},
      {"queueName":"Idle","cycleMaxId":null,"lastItemId":null,"lastCreatedUtc":null,"updatedUtc":null},
      {"queueName":"Completed","cycleMaxId":null,"lastItemId":null,"lastCreatedUtc":null,"lastOutcomeCode":"cycle_complete","updatedUtc":null},
      {"queueName":"Maximum","cycleMaxId":"9223372036854775807","lastItemId":"9223372036854775807","lastCreatedUtc":"${timestamp}","updatedUtc":"${timestamp}"}
    ]}`);
    queues.items.push({ queueName: 'Invalid', cycleMaxId: null, lastCreatedUtc: invalid,
      lastItemId: '9007199254740993', updatedUtc: invalid });
    const requests = [];
    let badHistory = true;
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: session,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
      request: async path => {
        requests.push(path);
        if (path.endsWith('/organizations')) return { data: organizationCatalog };
        if (path.includes('/workflow/queues')) return queues;
        return { items: badHistory ? [{ id: '3', createdUtc: invalid, status: 'failed' }]
          : [{ id: '1', createdUtc: timestamp, status: 'sent', sentUtc }] };
      } });
    controller.setStaff(owner); controller.activate();
    const assertProjection = () => {
      const rows = [...get('#queue-progress-table').querySelectorAll('tbody tr')];
      const cells = name => [...rows.find(row => row.cells[0].textContent === name).cells].map(cell => cell.textContent);
      assert.equal(cells('Active')[1], '9007199254740995');
      assert.equal(cells('Active')[2], 'Active');
      assert.equal(cells('Active')[3], `${new Date(timestamp).toLocaleString()} / 9007199254740993`);
      assert.equal(cells('Maximum')[1], '9223372036854775807');
      assert.equal(cells('Maximum')[3], `${new Date(timestamp).toLocaleString()} / 9223372036854775807`);
      assert.equal(cells('Empty')[1], '0');
      assert.equal(cells('Empty')[2], 'Empty', 'canonical string zero retains the empty-cycle sentinel');
      assert.equal(cells('Empty')[3], `${new Date(timestamp).toLocaleString()} / 0`);
      assert.equal(cells('Idle')[1], 'None');
      assert.equal(cells('Idle')[2], 'Idle');
      assert.equal(cells('Idle')[3], 'None');
      assert.equal(cells('Completed')[2], 'Completed');
      const times = [...get('#email-operations-table').querySelectorAll('time')];
      assert.equal(times[0].textContent, new Date(timestamp).toLocaleString());
      assert.equal(times[0].getAttribute('datetime'), timestamp);
      assert.equal(cells('Invalid')[3], `${invalid} / 9007199254740993`);
      const updated = rows[0].querySelector('time');
      assert.equal(updated.textContent, new Date(timestamp).toLocaleString());
      assert.equal(updated.getAttribute('datetime'), timestamp);
      assert.equal(get('#queue-progress-table').querySelector('img'), null);
      assert.equal(get('#email-operations-table').querySelector('img'), null);
      assert.doesNotMatch(get('#operations-view').textContent, /Invalid Date/);
    };
    assert.equal(await controller.refresh(), false);
    assert.match(get('#email-history-status').textContent, /unreadable response/);
    badHistory = false;
    assert.equal(await controller.refresh(), true);
    assertProjection();
    get('#operations-scope').value = '2';
    get('#operations-scope').dispatchEvent(new dom.window.Event('change'));
    assert.equal(await controller.refresh({ silent: true }), true);
    assert.ok(requests.some(path => path.includes('/workflow/queues?organizationId=2')));
    assertProjection();
    controller.dispose();
  });

  await fixture(async ({ load, get }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const session = createSessionIdentity(); session.accept(actor('a'));
    const pending = [], receipts = [];
    const options = { root: get('#operations-view'), sessionIdentity: session, announce() {},
      onScopeChange() {}, clearReceipt() {}, onReceipt: (...value) => receipts.push(value),
      request: async (path, init = {}) => {
        if (init.method === 'POST') return new Promise(resolve => pending.push({ path, init, resolve }));
        if (path.endsWith('/organizations')) return { data: organizationCatalog };
        return { items: [] };
      } };
    const first = createOperationsController(options); first.setStaff(session.preferences()); first.activate();
    const savingA = first.run('/api/asap/staff/email-operations/test', 'A email');
    assert.equal(first.inspectDeparture().blocked, false, 'route may be left while attempt survives');
    assert.equal(pending[0].init.signal, undefined);
    first.deactivate(); first.dispose();
    session.clear(); session.accept(actor('b'));
    const second = createOperationsController(options); second.setStaff(session.preferences()); second.activate();
    assert.equal(get('#run-workflow-now').disabled, false, 'B cannot be blocked by A recovery');
    const savingB = second.run('/api/asap/staff/email-operations/test', 'B email');
    const bKey = `asap.staff.operation.tenant-b.b.${encodeURIComponent(session.actor().key)}`;
    const bRecord = window.sessionStorage.getItem(bKey);
    pending[0].resolve(committedOperationResult(pending[0].path)); await savingA;
    assert.equal(window.sessionStorage.getItem(bKey), bRecord, 'A cannot clear B captured recovery');
    assert.equal(get('#run-workflow-now').disabled, true, 'old actor cannot release new actor controls');
    assert.equal(receipts[0][2].outcome, 'committed');
    assert.equal(session.isCurrent(receipts[0][1]), false);
    pending[1].resolve(committedOperationResult(pending[1].path)); await savingB;
    assert.equal(JSON.parse(window.sessionStorage.getItem(bKey)), JSON.parse(bRecord).operationId);
    assert.equal(get('#run-workflow-now').disabled, false);
    second.dispose();
    window.sessionStorage.setItem(bKey, JSON.stringify({ operationId: 'forged', path: '/api/asap/staff/email-operations/test', scope: 'all', message: 'Invalid' }));
    const third = createOperationsController(options); third.setStaff(session.preferences());
    assert.equal(get('#run-workflow-now').disabled, false, 'malformed records cannot acquire a command guard');
    third.dispose();
  });
  await fixture(async ({ load, get }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const session = createSessionIdentity(); session.accept(actor('a'));
    const reads = [], notices = [], receipts = [];
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: session,
      announce: message => notices.push(message), onScopeChange() {}, clearReceipt() {}, onReceipt: (...args) => receipts.push(args),
      request: async (path, init = {}) => init.method === 'POST' ? committedOperationResult(path)
        : new Promise(resolve => reads.push(resolve)) });
    controller.setStaff(session.preferences()); controller.activate();
    const running = controller.run('/api/asap/staff/email-operations/test', 'A email');
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(reads.length, 'committed attempt begins its disposable review reads');
    session.clear(); controller.signedOut(); session.accept(actor('b')); controller.setStaff(session.preferences()); controller.activate();
    const before = notices.length;
    for (const resolve of reads) resolve({ items: [] }); await running;
    assert.equal(receipts[0][2].outcome, 'committed');
    assert.equal(notices.length, before, 'retired post-commit review cannot announce over a replacement actor');
    controller.dispose();
  });
  for (const scenario of ['inactive', 'active', 'exact review unavailable', 'preferences', 'replacement', 'email body']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(); identity.accept(actor('a'));
      const paths = [], posts = [], notices = [];
      let uncertain = true, retired = false;
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce: message => notices.push(message), onScopeChange() {}, onReceipt() {}, clearReceipt() {},
        request: async (path, init = {}) => {
          if (init.method === 'POST') {
            posts.push({ path, init });
            if (uncertain) throw new Error('Response lost');
              return committedOperationResult(path);
          }
          paths.push(path);
          if (path.endsWith('/organizations')) return { data: organizationCatalog.map(item => item.id === 3
            ? { ...item, isActive: !retired || scenario !== 'inactive' } : item) };
          if (retired && scenario === 'exact review unavailable' && path.endsWith('organizationId=3')) throw new Error('Exact review unavailable');
          if (path.includes('reference=71')) return { items: [{ id: '71', organizationId: 3, status: 'failed',
            deliveryClass: 'business_event', lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=' }] };
          return { items: [] };
        } });
      controller.setStaff(identity.preferences()); controller.activate();
      // Queue projections supply OrganizationChoice{id,name}, not organization summaries.
      controller.setLibraries([{ id: 3, name: 'Library Three' }]);
      assert.deepEqual([...get('#operations-scope').options].map(option => option.value), ['all', '3'],
        'trusted queue choices retain the selectable library scope');
      get('#operations-scope').value = '3'; get('#operations-scope').dispatchEvent(new dom.window.Event('change'));
      await new Promise(resolve => setImmediate(resolve));
      await controller.run(scenario === 'email body' ? '/api/asap/staff/email-operations/71/retry'
        : '/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Retained operation', null,
        scenario === 'email body' ? { version: 'AAAAAAAAAAE=' } : undefined);
      const key = `asap.staff.operation.tenant-a.a.${encodeURIComponent(identity.actor().key)}`;
      const captured = JSON.parse(window.sessionStorage.getItem(key));
      assert.equal(captured.scope, '3'); assert.equal(posts[0].init.signal, undefined);
      retired = true; controller.retireCatalog(); assert.equal(controller.currentScope(), 'all');
      paths.length = 0;
      await controller.refresh();
      const retry = [...get('#operations-outcome').querySelectorAll('button')].find(button => button.textContent.includes('Retry same'));
      const retryable = !['inactive', 'exact review unavailable'].includes(scenario);
      assert.equal(Boolean(retry), retryable, `${scenario}: broad presentation cannot provide exact command evidence`);
      assert.equal(JSON.parse(window.sessionStorage.getItem(key)).scope, '3');
      if (scenario === 'inactive') assert.equal(paths.some(path => path.includes('organizationId=3')), false);
      else assert.equal(paths.filter(path => path.includes('organizationId=3')).length, 2, 'exact authority must be reviewed separately');
      if (!retry) { controller.dispose(); return; }
      if (scenario === 'replacement') {
        identity.clear(); identity.accept(actor('b')); controller.setStaff(identity.preferences());
        retry.click(); await new Promise(resolve => setImmediate(resolve));
        assert.equal(posts.length, 1, 'old evidence cannot authorize another actor');
      } else {
        if (scenario === 'preferences') {
          const preferences = identity.updatePreferences({ ...actor('a'), version: 'v2', displayName: 'New preference' }, identity.preferences());
          controller.setStaff(preferences);
        }
        uncertain = false; retry.click(); await new Promise(resolve => setImmediate(resolve));
        assert.equal(posts.length, 2);
        assert.equal(posts[1].path, posts[0].path, 'exact scope/path/operationId survive projection and preference replacement');
        assert.deepEqual(posts[1].init.body, posts[0].init.body);
      }
      controller.dispose();
    });
  }
  const sameIdActor = { ...actor('20'), organizationId: 3 };
  for (const change of [{ authenticationEmail: 'replacement@example.org' }, { role: 'admin' }, { organizationId: 4 }]) {
    for (const kind of ['legacy', 'modern foreign', 'missing evidence at modern key', 'foreign evidence at modern key']) {
      await fixture(async ({ load, get, dom }) => {
        const { createSessionIdentity, actorKey } = await load('session-identity');
        const { createOperationsController } = await loadOperationsController(load);
        const session = createSessionIdentity(); session.accept(sameIdActor);
        const posts = [];
        const options = { root: get('#operations-view'), sessionIdentity: session, announce() {},
          onScopeChange() {}, clearReceipt() {}, onReceipt() {},
          request: async (path, init = {}) => {
            if (init.method === 'POST') { posts.push({ path, init }); throw new Error('Response lost'); }
            if (path.endsWith('/organizations')) return { data: organizationCatalog };
            return { items: [] };
          } };
        const first = createOperationsController(options); first.setStaff(session.preferences()); first.activate();
        await first.run('/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Captured operation'); first.dispose();
        const oldKey = `asap.staff.operation.${sameIdActor.tenantId}.${sameIdActor.id}.${encodeURIComponent(actorKey(sameIdActor))}`;
        const oldRaw = dom.window.sessionStorage.getItem(oldKey);
        const replacement = { ...sameIdActor, ...change }; session.accept(replacement);
        let testedKey = oldKey, testedRaw = oldRaw;
        if (kind !== 'modern foreign') {
          testedKey = kind === 'legacy' ? `asap.staff.operation.${sameIdActor.tenantId}.${sameIdActor.id}`
            : `asap.staff.operation.${replacement.tenantId}.${replacement.id}.${encodeURIComponent(actorKey(replacement))}`;
          const legacy = JSON.parse(oldRaw);
          if (kind !== 'foreign evidence at modern key') delete legacy.actorKey;
          testedRaw = JSON.stringify(legacy); dom.window.sessionStorage.setItem(testedKey, testedRaw);
        }
        const second = createOperationsController(options); second.setStaff(session.preferences()); second.activate();
        assert.equal(await second.refresh(), true);
        const controls = ['#run-workflow-now', '#run-weekly-now', '#send-test-email', '#operations-scope'];
        for (const selector of controls) assert.equal(get(selector).disabled, false, `${kind} cannot block ${selector}`);
        assert.equal(await second.refresh(), true);
        assert.equal(get('#operations-outcome').hidden, true, 'foreign recovery cannot become current/reviewed');
        assert.equal(get('#operations-outcome button'), null, 'foreign or unverifiable evidence cannot expose Retry');
        assert.equal(posts.length, 1, 'review never dispatches a foreign retained command');
        second.signedOut(); second.dispose();
        assert.equal(dom.window.sessionStorage.getItem(testedKey), testedRaw, 'replacement actor cannot clear unverifiable or foreign evidence');
        assert.equal(dom.window.sessionStorage.getItem(oldKey), oldRaw);
      });
    }
  }
  for (const path of ['/api/asap/staff/workflow/weekly-summary/run-now?force=true', '/api/asap/staff/email-operations/71/retry']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity, actorKey } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const session = createSessionIdentity(); const owner = session.accept(sameIdActor);
      const posts = [], reads = [];
      const options = { root: get('#operations-view'), sessionIdentity: session, announce() {},
        onScopeChange() {}, clearReceipt() {}, onReceipt() {},
        request: async (requestPath, init = {}) => {
          if (init.method === 'POST') { posts.push({ path: requestPath, init }); throw new Error('Response lost'); }
          reads.push(requestPath);
          if (requestPath.includes('reference=71')) return { items: [{ id: '71', organizationId: 3, status: 'failed',
            deliveryClass: 'business_event', lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=' }] };
          return requestPath.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
        } };
      const first = createOperationsController(options); first.setStaff(owner); first.activate();
      // The queue/copy caller passes its restricted {id,name} projection.
      first.setLibraries([{ id: 3, name: 'Library Three' }]);
      assert.deepEqual([...get('#operations-scope').options].map(option => option.value), ['all', '3'],
        'trusted choices preserve the captured library scope for exact review');
      get('#operations-scope').value = '3'; get('#operations-scope').dispatchEvent(new dom.window.Event('change'));
      await new Promise(resolve => setImmediate(resolve));
      const body = path.endsWith('/retry') ? { version: 'AAAAAAAAAAE=' } : undefined;
      await first.run(path, 'Captured operation', null, body); first.dispose();
      const key = `asap.staff.operation.${sameIdActor.tenantId}.${sameIdActor.id}.${encodeURIComponent(actorKey(sameIdActor))}`;
      const raw = dom.window.sessionStorage.getItem(key), captured = JSON.parse(raw);
      const revised = session.updatePreferences({ ...sameIdActor, version: 'v2', displayName: 'Revised',
        weeklyActionSummaryEnabled: true, purchaseReminderDefault: true }, owner);
      const second = createOperationsController(options); second.setStaff(revised); second.activate();
      assert.equal(get('#run-workflow-now').disabled, true, 'exact actor revision restores command guard');
      assert.equal(get('#operations-outcome button'), null, 'restoration does not restore review authority');
      reads.length = 0; await second.refresh();
      assert.equal(reads.filter(value => value.endsWith('organizationId=3')).length, 2, 'captured scope reviewed independently of all projection');
      const { reviewedEmail, ...retained } = JSON.parse(dom.window.sessionStorage.getItem(key));
      assert.deepEqual(retained, captured, 'review cannot rewrite captured identity');
      const retry = get('#operations-outcome button'); assert.ok(retry);
      retry.click(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(posts[1].path, posts[0].path); assert.deepEqual(posts[1].init.body, posts[0].init.body);
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, captured.operationId);
      await second.refresh(); const oldRetry = get('#operations-outcome button'); assert.ok(oldRetry);
      session.accept({ ...revised, authenticationEmail: 'replacement@example.org' }); second.setStaff(session.preferences());
      oldRetry.click(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(posts.length, 2, 'actor replacement cannot reuse exact captured review');
      assert.equal(get('#run-workflow-now').disabled, false);
      second.dispose();
    });
  }
  for (const outcome of ['committed', 'uncertain']) {
    for (const replacement of ['newer', 'foreign']) {
      await fixture(async ({ load, get, dom }) => {
        const { createSessionIdentity } = await load('session-identity');
        const { createOperationsController } = await loadOperationsController(load);
        const session = createSessionIdentity(); session.accept(sameIdActor);
        let complete, reject;
        const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: session,
          announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
          request: path => new Promise((resolve, fail) => {
            complete = () => resolve(committedOperationResult(path)); reject = fail;
          }) });
        controller.setStaff(session.preferences()); controller.activate();
        const saving = controller.run('/api/asap/staff/email-operations/test', 'Pending operation');
        const key = `asap.staff.operation.${sameIdActor.tenantId}.${sameIdActor.id}.${encodeURIComponent(session.actor().key)}`;
        const saved = JSON.parse(dom.window.sessionStorage.getItem(key));
        // Keeping operationId identical reproduces the old overly broad cleanup.
        const next = JSON.stringify({ ...saved, ...(replacement === 'foreign'
          ? { actorKey: 'another-actor' } : { message: 'Newer record' }) });
        dom.window.sessionStorage.setItem(key, next); controller.dispose();
        if (outcome === 'committed') complete();
        else reject(new Error('Response lost'));
        await saving;
        assert.equal(dom.window.sessionStorage.getItem(key), next, `${outcome} cannot remove or rewrite a ${replacement} record`);
      });
    }
  }
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const session = createSessionIdentity(); session.accept(sameIdActor);
    const pending = [];
    const options = { root: get('#operations-view'), sessionIdentity: session, announce() {},
      onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') return new Promise(resolve => pending.push({ path, resolve }));
        return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
      } };
    const first = createOperationsController(options); first.setStaff(session.preferences()); first.activate();
    const saving = first.run('/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Reloaded operation'); first.dispose();
    const key = `asap.staff.operation.${sameIdActor.tenantId}.${sameIdActor.id}.${encodeURIComponent(session.actor().key)}`;
    const original = JSON.parse(dom.window.sessionStorage.getItem(key));
    const second = createOperationsController(options); second.setStaff(session.preferences()); second.activate(); await second.refresh();
    get('#operations-outcome button').click();
    const newerRaw = dom.window.sessionStorage.getItem(key), newer = JSON.parse(newerRaw);
    assert.equal(newer.operationId, original.operationId, 'reload retry preserves immutable command identity');
    assert.notEqual(newer.recordId, original.recordId, 'each dispatch owns distinct durable evidence');
    pending[0].resolve(committedOperationResult(pending[0].path)); await saving;
    assert.equal(dom.window.sessionStorage.getItem(key), newerRaw, 'pre-reload completion cannot clear a newer retry of the same operation');
    pending[1].resolve(committedOperationResult(pending[1].path)); await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)), original.operationId, 'new retry settles its own exact record');
    second.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(); identity.accept(actor('catalog-scope'));
    const paths = [];
    const key = `asap.staff.operation.${identity.actor().tenantId}.${identity.actor().id}.${encodeURIComponent(identity.actor().key)}`;
    const saved = {
      path: '/api/asap/staff/workflow/manual-runs',
      message: 'Retained branch workflow',
      scope: '20',
      operationId: '74c093a8-6d8b-4f8d-b38a-65521235ee4a',
      actorKey: identity.actor().key,
      body: null
    };
    dom.window.sessionStorage.setItem(key, JSON.stringify(saved));
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {},
      request: async path => {
        paths.push(path);
        return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
      } });
    controller.setStaff(identity.preferences()); controller.activate();
    assert.equal(await controller.refresh(), true);
    assert.deepEqual([...get('#operations-scope').options].map(option => option.value), ['all', '4', '3', '2'],
      'active code-2 libraries remain selectable while system, branch, inactive and unclassified rows stay excluded');
    assert.equal(get('#operations-outcome button'), null,
      'a retained command scoped to an active branch is not reviewable as a library operation');
    assert.equal(paths.some(path => path.includes('organizationId=20')), false,
      'branch scope cannot trigger exact command review reads');
    assert.equal(dom.window.sessionStorage.getItem(key), JSON.stringify(saved),
      'filtered presentation preserves the captured command without authorizing it');
    controller.dispose();
    for (const workflowReplay of [undefined, true]) {
      const legacy = JSON.stringify({ ...saved, scope: '3', path: '/api/asap/staff/workflow/run-now', workflowReplay });
      dom.window.sessionStorage.setItem(key, legacy);
      const restored = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async path =>
          path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] } });
      restored.setStaff(identity.preferences()); restored.activate(); await restored.refresh();
      assert.equal(get('#operations-outcome button'), null);
      assert.match(get('#operations-outcome').textContent, /older command/);
      assert.equal(get('#run-workflow-now').disabled, true);
      assert.equal(dom.window.sessionStorage.getItem(key), legacy);
      restored.dispose();
    }
  });
  for (const wrongRow of [false, true]) await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('legacy-test'));
    const operationId = 'db540bca-9621-42b7-a8f1-4b58bf7f99a9';
    const key = `asap.staff.operation.${owner.tenantId}.${owner.id}.${encodeURIComponent(identity.actor().key)}`;
    const scopedKey = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.3`;
    dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, actorKey: identity.actor().key,
      path: '/api/asap/staff/email-operations/test', scope: '3', message: 'Original test email' }));
    if (wrongRow) dom.window.sessionStorage.setItem(scopedKey, JSON.stringify({ operationId, id: '99',
      version: 'AAAAAAAAAAM=', pending: true }));
    let posts = 0;
    const observed = [];
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') { posts += 1; throw new Error('Legacy recovery must never POST.'); }
        if (path.endsWith('/organizations')) return { data: organizationCatalog };
        if (/\/email-operations\/(test|99)\?/.test(path)) {
          const url = new URL(path, 'https://localhost');
          observed.push(url.pathname.split('/').at(-1));
          assert.equal(url.searchParams.get('organizationId'), '3');
          assert.equal(url.searchParams.get('operationId'), operationId);
          if (url.pathname.endsWith('/99')) throw Object.assign(new Error('Wrong row'), { status: 404, response: { code: 'not_found' } });
          return { code: 'ok', data: { id: '9223372036854775807', organizationId: 3, status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } };
        }
        return { items: [] };
      } });
    controller.setStaff(owner); controller.activate(); await controller.refresh();
    assert.equal(posts, 0);
    assert.deepEqual(observed, wrongRow ? ['99', 'test'] : ['test'], 'legacy recovery resolves the original UUID in its library');
    assert.equal(get('#email-test-scope').value, '1', 'legacy recovery keeps its own scope when the visible test is System');
    assert.equal(get('#run-workflow-now').disabled, false);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)), operationId);
    const recovered = JSON.parse(dom.window.sessionStorage.getItem(scopedKey));
    assert.equal(recovered.operationId, operationId);
    assert.equal(recovered.id, '9223372036854775807');
    assert.equal(recovered.pending, false);
    controller.dispose();
  });
  const status200Commands = [
    { selector: '#run-workflow-now', path: '/api/asap/staff/workflow/manual-runs', message: 'Workflow run' },
    { selector: '#run-weekly-now', path: '/api/asap/staff/workflow/weekly-summary/run-now?force=true', message: 'Weekly summary' },
    // The shared email-test controller owns the new visible action; this entry
    // retains the generic legacy acknowledgement/recovery contract.
    { legacyTest: true, path: '/api/asap/staff/email-operations/test', message: 'Test email' },
    { retry: true, path: '/api/asap/staff/email-operations/71/retry', message: 'Email retry 71', body: { version: 'AAAAAAAAAAE=' } }
  ];
  for (const command of status200Commands) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity();
      const ownerA = identity.accept(actor('a'));
      const posts = [], receipts = [];
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, clearReceipt() {}, onReceipt: (...args) => receipts.push(args),
        request: async (path, init = {}) => {
          if (init.method === 'POST') {
            posts.push({ path, init });
            throw Object.assign(new Error('HTTP 200 operation result is unknown.'), {
              status: 200, outcomeUnknown: true
            });
          }
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          if (path.includes('/email-operations')) return { items: [
            { id: '71', organizationId: 3, status: 'failed', deliveryClass: 'operational_test', version: 'AAAAAAAAAAE=',
              lastErrorCode: 'mail_not_configured', canRetry: true }
          ] };
          return { items: [] };
        } });
      controller.setStaff(ownerA);
      controller.setLibraries([{ id: 3, name: 'Library Three' }]);
      controller.activate();
      get('#operations-scope').value = '3';
      get('#operations-scope').dispatchEvent(new dom.window.Event('change'));
      await controller.refresh();

      if (command.retry) {
        get('#email-view-scope').value = '3';
        get('#email-view-scope').dispatchEvent(new dom.window.Event('change'));
        await controller.refresh();
        const row = [...get('#email-operations-table').querySelectorAll('tr')]
          .find(item => item.textContent.includes('71'));
        assert.ok(row, 'retry-email witness loads the captured failed row');
        row.querySelector('button').click();
      } else if (command.legacyTest) {
        void controller.run(command.path, command.message);
      } else {
        get(command.selector).click();
      }
      for (let attempt = 0; attempt < 20 && posts.length === 0; attempt++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      for (let attempt = 0; attempt < 5; attempt++) await new Promise(resolve => setImmediate(resolve));

      assert.equal(posts.length, 1, `${command.message}: one uncertain POST is captured and never replayed`);
      assert.ok(posts[0].path.startsWith(command.path), `${command.message}: dispatch uses its real command path`);
      assert.equal(posts[0].init.body?.version, command.body?.version);
      assert.equal(receipts.length, 1, `${command.message}: a status-200 unknown result creates one owner-bound receipt`);
      assert.equal(receipts[0][1].id, ownerA.id);
      assert.equal(receipts[0][2].outcome, 'uncertain');
      assert.equal(receipts[0][2].scope, '3', 'receipt retains the scope captured at dispatch');

      const keyA = `asap.staff.operation.${ownerA.tenantId}.${ownerA.id}.${encodeURIComponent(identity.actor().key)}`;
      const rawA = dom.window.sessionStorage.getItem(keyA);
      assert.ok(rawA, `${command.message}: uncertain dispatch evidence remains stored`);
      const savedA = JSON.parse(rawA);
      assert.equal(savedA.actorKey, identity.actor().key);
      assert.equal(savedA.scope, '3');
      assert.equal(savedA.path, command.path);
      assert.equal(savedA.body?.version, command.body?.version);

      identity.clear();
      const ownerB = identity.accept(actor('b'));
      controller.setStaff(ownerB);
      const keyB = `asap.staff.operation.${ownerB.tenantId}.${ownerB.id}.${encodeURIComponent(identity.actor().key)}`;
      assert.equal(dom.window.sessionStorage.getItem(keyB), null, 'replacement actor cannot adopt actor A command evidence');
      assert.equal(dom.window.sessionStorage.getItem(keyA), rawA, 'actor B cannot clear actor A uncertain evidence');
      assert.equal(posts.length, 1, 'actor replacement does not retry the uncertain command');
      controller.dispose();
    });
  }
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('journal-owner'));
    let posts = 0;
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') posts++;
        return path.endsWith('/organizations') ? { data: organizationCatalog } : { items: [] };
      } });
    controller.setStaff(owner); controller.activate(); await controller.refresh();
    const key = `asap.staff.operation.${owner.tenantId}.${owner.id}.${encodeURIComponent(identity.actor().key)}`;
    const saved = JSON.stringify({ path: '/api/asap/staff/workflow/manual-runs', scope: 'all', message: 'Workflow run',
      workflowReplay: true, operationId: '24a4c41d-0fd9-4b59-b9ca-ab018a5de12e', actorKey: identity.actor().key });
    dom.window.sessionStorage.setItem(key, saved);
    get('#run-workflow-now').click(); await settle();
    assert.equal(posts, 0, 'a writer checks the journal even without a pageshow notification');
    assert.equal(dom.window.sessionStorage.getItem(key), saved);
    assert.equal(get('#run-workflow-now').disabled, true);
    assert.match(get('#operations-outcome').textContent, /unconfirmed/);
    await controller.refresh();
    const oldRetry = get('#operations-outcome button');
    const replacement = JSON.stringify({ ...JSON.parse(saved), operationId: '9a96aee0-3505-4a91-a2b1-0393ad05bdcc' });
    dom.window.sessionStorage.setItem(key, replacement);
    oldRetry.click(); await settle();
    assert.equal(posts, 0);
    assert.equal(dom.window.sessionStorage.getItem(key), replacement);
    assert.equal(get('#operations-outcome button'), null, 'the replacement needs its own review');
    controller.dispose();
  });
  const invalidAcknowledgements = [
    ...['broken', 'AAAAAAAAAAA=', 'AAAAAAAAAAE='].map(version => ({
      name: 'email retry acknowledgement with invalid or unadvanced version ' + version,
      path: '/api/asap/staff/email-operations/9007199254740993/retry', body: { version: 'AAAAAAAAAAE=' },
      result: { code: 'queued', data: { id: '9007199254740993', dispatchDelayed: false, version } }
    })),
    { name: 'workflow result without a job id', path: '/api/asap/staff/workflow/manual-runs',
      result: { code: 'queued', organizationId: 1 } },
    { name: 'workflow result for a different scope', path: '/api/asap/staff/workflow/manual-runs',
      result: { code: 'queued', jobId: 'job-1', organizationId: 2 } },
    { name: 'forced weekly result for a different operation id', path: '/api/asap/staff/workflow/weekly-summary/run-now?force=true',
      result: { code: 'queued', jobId: 'job-1', organizationId: 1,
        manualRunId: '00000000-0000-4000-8000-000000000000' } },
    { name: 'workflow cannot return the email-only suppressed code', path: '/api/asap/staff/workflow/manual-runs',
      result: { code: 'suppressed', jobId: 'job-1', organizationId: 1 } },
    { name: 'email test result missing its version', path: '/api/asap/staff/email-operations/test',
      result: { code: 'queued', data: { id: '9007199254740993', dispatchDelayed: false } } },
    { name: 'email replay missing its prior status', path: '/api/asap/staff/email-operations/test',
      result: { code: 'queued', data: { id: '9007199254740993', version: 'AAAAAAAAAAI=', replayed: true } } },
    { name: 'email retry result with a different bigint id', path: '/api/asap/staff/email-operations/9007199254740993/retry',
      body: { version: 'AAAAAAAAAAE=' },
      result: { code: 'queued', data: { id: '9007199254740992', version: 'AAAAAAAAAAI=', dispatchDelayed: false } } },
    { name: 'email test result with a zero bigint id', path: '/api/asap/staff/email-operations/test',
      result: { code: 'queued', data: { id: '0', code: null, dispatchDelayed: false, version: 'AAAAAAAAAAI=' } } },
    { name: 'email test result with a noncanonical bigint id', path: '/api/asap/staff/email-operations/test',
      result: { code: 'queued', data: { id: '01', code: null, dispatchDelayed: false, version: 'AAAAAAAAAAI=' } } },
    { name: 'email test result with an overflowing bigint id', path: '/api/asap/staff/email-operations/test',
      result: { code: 'queued', data: { id: '9223372036854775808', code: null, dispatchDelayed: false, version: 'AAAAAAAAAAI=' } } },
    { name: 'email test result with a numeric id', path: '/api/asap/staff/email-operations/test',
      result: { code: 'queued', data: { id: 42, code: null, dispatchDelayed: false, version: 'AAAAAAAAAAI=' } } },
    { name: 'email retry with an overflowing path and matching result id',
      path: '/api/asap/staff/email-operations/9223372036854775808/retry', body: { version: 'AAAAAAAAAAE=' },
      result: { code: 'queued', data: { id: '9223372036854775808', version: 'AAAAAAAAAAI=', dispatchDelayed: false } } }
  ];
  for (const invalid of invalidAcknowledgements) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity();
      const owner = identity.accept(actor('shape'));
      const posts = [], receipts = [];
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, clearReceipt() {}, onReceipt: (...args) => receipts.push(args),
        request: async (path, init = {}) => {
          if (init.method === 'POST') { posts.push({ path, init }); return invalid.result; }
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          if (path.includes('/email-operations')) return { items: [
            { id: '9007199254740993', status: 'failed', deliveryClass: 'business_event',
              lastErrorCode: 'mail_not_configured', canRetry: true, version: 'AAAAAAAAAAE=' }
          ] };
          return { items: [] };
        } });
      controller.setStaff(owner); controller.activate();
      await controller.run(invalid.path, invalid.name, null, invalid.body);
      assert.equal(posts.length, 1, `${invalid.name}: exactly one dispatch is made`);
      assert.equal(receipts.length, 1, `${invalid.name}: malformed 2xx retains a single owner-bound receipt`);
      assert.equal(receipts[0][1].id, owner.id);
      assert.equal(receipts[0][2].outcome, 'uncertain', `${invalid.name}: malformed 2xx is not confirmed`);
      assert.equal(get('#operations-outcome').hidden, false);
      assert.equal(get('#operations-outcome button'), null, `${invalid.name}: no retry before authoritative review`);
      for (const selector of ['#run-workflow-now', '#run-weekly-now', '#send-test-email']) {
        assert.equal(get(selector).disabled, true, `${invalid.name}: controls remain guarded`);
      }
      const key = `asap.staff.operation.${owner.tenantId}.${owner.id}.${encodeURIComponent(identity.actor().key)}`;
      const raw = dom.window.sessionStorage.getItem(key);
      assert.ok(raw, `${invalid.name}: operation identity remains durably reviewable`);
      const saved = JSON.parse(raw);
      assert.equal(saved.path, invalid.path);
      assert.equal(saved.body?.version, invalid.body?.version);
      if (invalid.path.includes('force=true')) {
        assert.equal(new URL(posts[0].path, 'https://localhost').searchParams.get('operationId'), saved.operationId,
          'the forced result is checked against the exact persisted operation identity');
      }
      if (invalid.path.endsWith('/retry')) {
        assert.equal(posts[0].path, invalid.path);
        assert.equal(posts[0].init.body.version, 'AAAAAAAAAAE=');
      }
      await controller.run(invalid.path, invalid.name, null, invalid.body);
      assert.equal(posts.length, 1, `${invalid.name}: a malformed response cannot cause a blind second POST`);
      assert.equal(dom.window.sessionStorage.getItem(key), raw,
        `${invalid.name}: malformed response preserves exact captured identity`);
      controller.dispose();
    });
  }
  for (const result of [
    { code: 'suppressed', data: { id: '9007199254740993', code: 'mail_not_configured',
      dispatchDelayed: false, version: 'AAAAAAAAAAE=' } },
    { code: 'queued', data: { id: '9007199254740993', code: null, version: 'AAAAAAAAAAE=',
      replayed: true, status: 'pending' } },
    { code: 'queued', data: { id: '9223372036854775807', code: null, version: 'AAAAAAAAAAE=',
      replayed: true, status: 'pending' } }
  ]) {
    await fixture(async ({ load, get }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(); const owner = identity.accept(actor('shape-positive'));
      const receipts = [];
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, clearReceipt() {}, onReceipt: (...args) => receipts.push(args),
        request: async (path, init = {}) => {
          if (init.method === 'POST') return result;
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          return { items: [] };
        } });
      controller.setStaff(owner); controller.activate();
      await controller.run('/api/asap/staff/email-operations/test', 'Test email');
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0][2].outcome, 'committed', 'canonical suppression and replay envelopes remain valid outcomes');
      if (result.code === 'suppressed') assert.match(receipts[0][0], /suppressed; no email was sent/i);
      else assert.match(receipts[0][0], new RegExp(`already recorded as pending\\. Review email operation ${result.data.id}`, 'i'));
      controller.dispose();
    });
  }
  for (const recovery of [
    { organizationId: 2, id: '9007199254740993' },
    { organizationId: 2, id: null },
    { organizationId: 1, id: null }
  ]) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('remembered-test'));
      const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.${recovery.organizationId}`;
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: recovery.id, pending: true }));
      const calls = [];
      let status = 'failed', pause = false, resolveOld, oldStarted;
      const started = new Promise(resolve => { oldStarted = resolve; });
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
          calls.push({ path, init });
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          if (/\/email-operations\/(test|9007199254740993)\?/.test(path)) {
            if (pause) { pause = false; oldStarted(); return new Promise(resolve => { resolveOld = resolve; }); }
            return { code: 'ok', data: { id: '9007199254740993', organizationId: recovery.organizationId,
              status, sentUtc: status === 'sent' ? sentUtc : null, lastErrorCode: status === 'failed' ? 'provider_timeout' : null,
              deliveryMode: 'postmark', version: status === 'failed' ? 'AAAAAAAAAAE=' : 'AAAAAAAAAAI=' } };
          }
          return { items: [] }; // The bounded log deliberately contains no matching row.
        } });
      controller.setStaff(owner); controller.activate();
      await controller.openEmailScope(recovery.organizationId);
      assert.equal(get('#send-test-email').disabled, true, 'an empty visible log cannot resolve an uncertain exact test');
      assert.equal(get('#email-operations-table tbody tr').querySelectorAll('td').length, 1,
        'an exact remembered test never adds a row to an empty filtered history page');
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, true);
      const exact = calls.filter(call => /\/email-operations\/(test|9007199254740993)\?/.test(call.path));
      assert.ok(exact.length > 0);
      assert.ok(exact[0].path.includes(`organizationId=${recovery.organizationId}`));
      assert.ok(exact[0].path.includes(recovery.id || `operationId=${operationId}`));
      if (recovery.organizationId === 1) {
        assert.equal(controller.currentScope(), '1');
        assert.ok(calls.some(call => new URL(call.path, 'https://localhost').searchParams.get('scope') === 'system'), 'the explicit System view includes System history');
      }
      pause = true;
      const oldRefresh = controller.refresh(); await started;
      status = 'sent';
      await controller.refresh();
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, false);
      resolveOld({ code: 'ok', data: { id: '9007199254740993', organizationId: recovery.organizationId,
        status: 'failed', lastErrorCode: 'provider_timeout', deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } });
      await oldRefresh;
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, false, 'a stale status reply cannot replace a newer sent result');
      assert.match(get('#email-operations-table tbody tr').textContent, /No email operations match/,
        'exact recovery stays independent of the empty history page');
      assert.equal(get('#send-test-email').disabled, false);
      assert.equal(get('#operations-email-test [data-email-test="result"]').hidden, true);
      const beforeMainRefresh = calls.length;
      get('#refresh-operations').click();
      for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve));
      assert.ok(calls.length > beforeMainRefresh, 'the main refresh control reloads operational data');
      assert.equal(calls.filter(call => call.init.method === 'POST').length, 0, 'refresh never sends, retries, or retires a test');
      controller.dispose();
    });
  }
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity();
    let owner = identity.accept(actor('visible-A')), resolveOld;
    const paused = new Promise(resolve => { resolveOld = resolve; });
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async path => {
        if (path.endsWith('/organizations')) return { data: organizationCatalog };
        const query = new URL(path, 'https://localhost').searchParams;
        const scope = query.get('scope') || query.get('organizationId') || 'all';
        const name = `${identity.preferences().id}-${scope}`;
        if (path.includes('/workflow/queues')) {
          if (scope === '2') return paused;
          return { items: [{ queueName: `queue-${name}` }] };
        }
        const id = identity.preferences().id === 'visible-A' ? scope === 'system' ? '12' : '11' : '13';
        return { items: [{ id, status: 'failed' }] };
      } });
    controller.setStaff(owner); controller.activate(); await controller.refresh();
    assert.match(get('#queue-progress-table').textContent, /queue-visible-A-all/);
    assert.equal(get('#email-operations-table tbody td').textContent, '11');
    get('#email-view-scope').value = '2';
    get('#email-view-scope').dispatchEvent(new dom.window.Event('change'));
    assert.match(get('#queue-progress-table').textContent, /queue-visible-A-all/, 'history scope changes preserve independent workflow rows');
    assert.equal(get('#email-operations-table tbody tr'), null, 'scope changes remove old email rows before awaiting reads');
    get('#email-view-scope').value = 'system';
    get('#email-view-scope').dispatchEvent(new dom.window.Event('change'));
    await controller.refresh();
    assert.equal(get('#email-operations-table tbody td').textContent, '12');
    resolveOld({ items: [{ queueName: 'stale-library-2' }] });
    for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve));
    assert.doesNotMatch(get('#operations-view').textContent, /stale-library-2/);
    owner = identity.accept(actor('visible-B')); controller.setStaff(owner);
    assert.doesNotMatch(get('#queue-progress-table').textContent, /visible-A/, 'account changes remove old queue data synchronously');
    assert.equal(get('#email-operations-table tbody tr'), null, 'account changes remove old email data synchronously');
    await controller.refresh();
    assert.equal(get('#email-operations-table tbody td').textContent, '13');
    controller.deactivate();
    assert.equal(get('#email-operations-table tbody tr'), null, 'leaving the screen retires its rendered context');
    controller.dispose();
  });
  for (const failure of ['queues', 'email-operations']) {
    for (const knownReference of [false, true]) {
      await fixture(async ({ load, get, dom }) => {
        const { createSessionIdentity } = await load('session-identity');
        const { createOperationsController } = await loadOperationsController(load);
        const identity = createSessionIdentity(), owner = identity.accept(actor('independent-recovery'));
        const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
        const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
        dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, pending: true,
          id: knownReference ? '9007199254740993' : null }));
        let recover = false;
        const calls = [], announcements = [];
        const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
          announce: (...args) => announcements.push(args), onScopeChange() {}, onReceipt() {}, clearReceipt() {},
          request: async (path, init = {}) => {
            calls.push({ path, init });
            if (/\/email-operations\/(test|9007199254740993)\?/.test(path)) {
              if (!recover) throw new Error('Exact lookup was temporarily unavailable');
              return { code: 'ok', data: { id: '9007199254740993', organizationId: 1,
                status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } };
            }
            if (path.split('?')[0].endsWith(`/${failure}`)) throw new Error(`${failure} is unavailable`);
            if (path.endsWith('/organizations')) return { data: organizationCatalog };
            return { items: [] };
          } });
        controller.setStaff(owner); controller.activate(); await settle();
        assert.equal(get('#send-test-email').disabled, true);
        assert.match(get('#operations-email-test [data-email-test="result"]').textContent, /unconfirmed/);
        recover = true;
        assert.equal(await controller.refresh(), false, 'table failures remain failures after independent exact reconciliation');
        const stored = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(stored.operationId, operationId);
        assert.equal(stored.id, '9007199254740993');
        assert.equal(stored.pending, false, 'a recovered exact read resolves the original intent despite unrelated table failure');
        assert.equal(get('#send-test-email').disabled, false);
        assert.equal(get('#operations-email-test [data-email-test="result"]').hidden, true);
        assert.ok(announcements.some(([message, tone]) => message === `${failure} is unavailable` && tone === 'error'));
        const lookups = calls.filter(call => /\/email-operations\/(test|9007199254740993)\?/.test(call.path));
        assert.equal(lookups.length, 2);
        assert.ok(lookups.every(call => call.path.includes(knownReference ? '/9007199254740993?' : `operationId=${operationId}`)));
        assert.equal(calls.filter(call => call.init.method === 'POST').length, 0, 'refresh never resends, retries, or retires');
        assert.equal(dom.window.sessionStorage.getItem(`${key}.retirement-references`), null);
        controller.dispose();
      });
    }
  }
  for (const readiness of ['blocked', 'unavailable']) {
    for (const refreshPending of [false, true]) {
      await fixture(async ({ load, get, dom }) => {
        const originalNow = Date.now;
        let now = originalNow();
        Date.now = () => now;
        try {
          const { createSessionIdentity } = await load('session-identity');
          const { createOperationsController } = await load('operations-controller');
          const identity = createSessionIdentity(), owner = identity.accept(actor('retirement-focus'));
          const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
          const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
          dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, pending: true, id: null }));
          let holdTables = false, releaseTables;
          const held = new Promise(resolve => { releaseTables = resolve; });
          const calls = [];
          const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
            announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
              calls.push({ path, init });
              if (path.includes('/test-context')) {
                if (readiness === 'unavailable') throw new Error('Saved context is temporarily unavailable');
                return { code: 'ok', data: { organizationId: 1, scopeName: 'System', deliveryMode: 'postmark',
                  state: 'blocked', blockingReason: 'mail_not_configured', configurationVersion: 'A'.repeat(64) } };
              }
              if (path.includes('/email-operations/test?')) throw Object.assign(new Error('Not recorded'), { status: 404, response: { code: 'not_found' } });
              if (path.endsWith('/organizations')) return { data: organizationCatalog };
              if (holdTables && path.includes('/workflow/queues')) return held;
              return { items: [] };
            } });
          get('#operations-view').hidden = false;
          controller.setStaff(owner); controller.activate(); await settle();
          now += 60001; await controller.refresh();
          const retire = get('#operations-email-test [data-email-test="retire"]');
          assert.equal(retire.hidden, false);
          assert.equal(get('#send-test-email').disabled, true);
          let loading;
          if (refreshPending) { holdTables = true; loading = controller.refresh(); await settle(); }
          retire.focus(); retire.click(); await settle();
          assert.equal(retire.hidden, true);
          const focus = get(refreshPending ? '#email-operations-table' : '#refresh-operations');
          assert.equal(dom.window.document.activeElement, focus, `${readiness}: retirement focuses an enabled visible recovery control`);
          assert.equal(Boolean(focus.disabled), false);
          const result = get('#operations-email-test [data-email-test="result"]');
          assert.equal(result.hidden, false);
          assert.equal(result.getAttribute('aria-live'), 'polite');
          assert.match(result.textContent, /Retired the unrecorded client request/);
          assert.match(result.textContent, readiness === 'blocked' ? /Configure the System Postmark credential/ : /Saved test-email context is unavailable/);
          const stored = JSON.parse(dom.window.sessionStorage.getItem(key));
          assert.equal(stored.operationId, operationId); assert.equal(stored.retired, true);
          assert.equal(calls.filter(call => call.init.method === 'POST').length, 0);
          if (loading) { releaseTables({ items: [] }); await loading; }
          controller.dispose();
        } finally { Date.now = originalNow; }
      });
    }
  }
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    const identity = createSessionIdentity(), owner = identity.accept(actor('visible-current-test'));
    const currentId = '9007199254740993', createdUtc = '2026-11-03T13:00:00Z';
    const failures = Array.from({ length: 25 }, (_, index) => ({ id: String(1024 - index),
      organizationId: 1, status: 'failed', deliveryClass: 'business_event',
      createdUtc: '2026-11-02T13:00:00Z', canRetry: false }));
    const calls = [];
    let queued = false, included = false, status = 'pending';
    const exact = () => ({ id: currentId, organizationId: 1, status, deliveryClass: 'operational_test',
       createdUtc, deliveryMode: 'postmark', version: status === 'failed' ? 'AAAAAAAAAAI=' : 'AAAAAAAAAAE=',
       lastErrorCode: status === 'failed' ? 'mail_not_configured' : null,
      canRetry: true }); // Exact-read responses never provide retry authority.
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        calls.push({ path, init });
        const url = new URL(path, 'https://localhost');
        if (init.method === 'POST') { queued = true; return committedOperationResult(path); }
        if (url.pathname.endsWith('/organizations')) return { data: organizationCatalog };
        if (url.pathname.endsWith(`/email-operations/${currentId}`)) return { code: 'ok', data: exact() };
        if (url.pathname.endsWith('/email-operations')) {
          const show = queued && included && url.searchParams.get('scope') === 'all' && identity.preferences() === owner;
          return { items: show ? [{ ...exact(), canRetry: status === 'failed' }, ...failures.slice(0, 24)] : failures };
        }
        return { items: [] };
      } });
    controller.setStaff(owner); controller.activate(); await controller.refresh();
    assert.equal(get('#email-operations-table tbody').rows.length, 25);
    const beforeSend = calls.length;
    get('#send-test-email').click(); await settle();
    const rows = () => [...get('#email-operations-table tbody').rows];
    assert.equal(rows().length, 25, 'exact test recovery never changes the server page size or count');
    assert.ok(rows().every(row => row.cells[0].textContent !== currentId), 'a queued test excluded by history remains in the separate recovery panel');
    assert.match(get('#operations-email-test').textContent, new RegExp(currentId));
    assert.deepEqual(rows().map(row => row.cells[0].textContent), failures.map(row => row.id), 'server row order is retained');
    assert.ok(calls.slice(beforeSend).some(call => call.init.method !== 'POST' && new URL(call.path, 'https://localhost').pathname.endsWith('/email-operations')));
    included = true; await controller.refresh();
    assert.equal(rows().length, 25);
    assert.equal(rows().filter(row => row.cells[0].textContent === currentId).length, 1, 'a reference already in the fresh list is not duplicated');
    status = 'failed'; included = false; await controller.refresh();
    assert.equal(rows()[0].querySelector('button'), null, 'exact-only failure evidence cannot invent a retry snapshot');
    included = true; await controller.refresh();
    assert.equal(rows().filter(row => row.cells[0].textContent === currentId).length, 1);
    assert.equal(rows()[0].querySelector('button').textContent.trim(), 'Retry', 'fresh listed retry proof stays on its complete listed row');
    assert.equal(calls.filter(call => call.init.method === 'POST').length, 1, 'submission and follow-up reads create one test request');
    get('#email-view-scope').value = '2'; get('#email-view-scope').dispatchEvent(new dom.window.Event('change'));
    assert.doesNotMatch(get('#email-operations-table').textContent, new RegExp(currentId), 'scope transitions immediately retire the exact row');
    await controller.refresh();
    assert.doesNotMatch(get('#email-operations-table').textContent, new RegExp(currentId));
    await controller.openEmailScope(1);
    assert.match(get('#operations-email-test').textContent, new RegExp(currentId));
    const replacement = identity.accept(actor('different-current-test-owner')); controller.setStaff(replacement);
    assert.doesNotMatch(get('#email-operations-table').textContent, new RegExp(currentId), 'account transitions retire the prior exact row');
    await controller.refresh();
    assert.doesNotMatch(get('#email-operations-table').textContent, new RegExp(currentId), 'a later load cannot reuse another account’s exact result');
    controller.dispose();
  });
  for (const update of ['poll', 'replacement', 'audit-poll', 'audit-failure', 'listed-queue', 'listed-audit']) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const identity = createSessionIdentity(), owner = identity.accept(actor('latest-visible-test'));
      const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
      const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, pending: true, status: 'pending' }));
      const clock = controlledTimers(dom.window);
      const delayedAudit = update.startsWith('audit-') || update === 'listed-audit';
      const listed = update.startsWith('listed-');
      const listedRow = { id, organizationId: 1, status: 'pending', deliveryClass: 'operational_test',
        createdUtc: '2026-11-03T13:00:00Z', deliveryMode: 'postmark', version: 'AAAAAAAAAAE=', canRetry: false };
      let releaseTable, status = 'pending', observations = 0;
      const table = new Promise(resolve => { releaseTable = resolve; });
      const calls = [];
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
          calls.push({ path, init });
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          if (path.endsWith('/workflow/queues') && update === 'listed-queue') return table;
          if (path.split('?')[0].endsWith('/email-operations')) return listed ? { items: [listedRow] } : delayedAudit ? { items: [] } : table;
          if (path.includes('/staff/audit?')) {
            await table;
            if (update === 'audit-failure') throw new Error('Audit read failed');
            return { code: 'ok', data: { items: [], count: 0, page: 1, pageSize: 25, actors: [], libraries: [] } };
          }
          if (path.includes(`/email-operations/${id}?`)) {
            observations += 1;
            return { code: 'ok', data: { id, organizationId: 1, status, deliveryMode: 'postmark',
              deliveryClass: 'operational_test', createdUtc: '2026-11-03T13:00:00Z',
              sentUtc: status === 'sent' ? '2026-11-03T13:01:00Z' : null, version: status === 'sent' ? 'AAAAAAAAAAI=' : 'AAAAAAAAAAE=' } };
          }
          return { items: [] };
        } });
      controller.setStaff(owner); controller.activate(delayedAudit ? { section: 'audit' } : undefined); await settle();
      const loading = controller.refresh(); await settle();
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).status, 'pending');
      const beforePoll = observations;
      if (update !== 'replacement') {
        status = 'sent'; clock.advance(2000); await settle();
        assert.equal(observations, beforePoll + 1, 'useful automatic observation remains enabled while table reads are slow');
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).status, 'sent');
      } else if (update === 'replacement') {
        dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId: '2d52da70-c805-4e99-ac52-b2f30cab4120',
          id: '9007199254740995', pending: true, status: 'pending' }));
      }
      releaseTable({ items: [] }); await loading;
      if (listed && update !== 'replacement') {
        const row = get('#email-operations-table tbody tr');
        assert.equal(get('#email-operations-table tbody').rows.length, 1, 'the current reference is rendered once');
        assert.equal(row.cells[0].textContent, id);
        assert.match(row.textContent, /Provider accepted/);
        assert.doesNotMatch(row.textContent, /Queued/);
        assert.equal(row.querySelector('button'), null);
      } else if (update === 'replacement') {
        assert.doesNotMatch(get('#email-operations-table').textContent, new RegExp(id), 'a storage-replaced operation cannot fall back to the captured old row');
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, '2d52da70-c805-4e99-ac52-b2f30cab4120');
      } else {
        assert.doesNotMatch(get('#email-operations-table').textContent, new RegExp(id), 'exact-only observations never add rows to the history page');
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).status, 'sent');
      }
      assert.equal(calls.filter(call => call.init.method === 'POST').length, 0, 'polling and table rendering are read-only');
      controller.dispose();
    });
  }
  for (const scenario of [
    { name: 'newer exact acceptance', exact: 'sent', exactNewer: true, listed: 'failed', retry: false, label: /Provider accepted/ },
    { name: 'newer exact ambiguity removes old retry proof', exact: 'failed', error: 'provider_timeout', exactNewer: true, listed: 'failed', retry: false, label: /Acceptance unconfirmed/ },
    { name: 'newer listed retry is pending again', exact: 'failed', listed: 'pending', retry: false, label: /Queued/ },
    { name: 'newer listed certified failure', exact: 'sent', listed: 'failed', retry: true, label: /Failed/ },
    { name: 'equal complete listed snapshot', exact: 'failed', equal: true, listed: 'failed', retry: true, label: /Failed/ },
    { name: 'equal-version timeout revokes listed retry', exact: 'failed', equal: true, error: 'provider_timeout', listed: 'failed', retry: false, label: /Acceptance unconfirmed/ },
    { name: 'equal-version delivery modes disagree', exact: 'sent', equal: true, exactMode: 'file', listed: 'sent', retry: false, label: /Acceptance unconfirmed/ },
    { name: 'malformed listed token cannot supply retry proof', exact: 'sent', listed: 'failed', malformedList: true, retry: false, label: /Provider accepted/ }
  ]) {
    await fixture(async ({ load, get, dom }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await loadOperationsController(load);
      const clock = controlledTimers(dom.window);
      const identity = createSessionIdentity(), owner = identity.accept(actor('snapshot-order'));
      const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      const older = Buffer.from('7fffffffffffffff', 'hex').toString('base64');
      const newer = Buffer.from('8000000000000000', 'hex').toString('base64');
      const exactVersion = scenario.exactNewer || scenario.equal ? newer : older;
      const listedVersion = scenario.malformedList ? 'unreadable' : scenario.exactNewer ? older : newer;
      const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, status: 'pending', pending: true }));
      const posts = [];
      let exactReads = 0;
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
          if (init.method === 'POST') { posts.push({ path, init }); return committedOperationResult(path); }
          if (path.endsWith('/organizations')) return { data: organizationCatalog };
          if (path.split('?')[0].endsWith('/email-operations')) return { items: [{ id, organizationId: 1, status: scenario.listed,
            sentUtc: scenario.listed === 'sent' ? sentUtc : null,
            lastErrorCode: scenario.listed === 'failed' ? 'mail_not_configured' : null,
            deliveryClass: 'operational_test', deliveryMode: 'postmark', version: listedVersion, canRetry: scenario.listed === 'failed' }] };
          if (path.includes(`/email-operations/${id}?`)) {
            exactReads += 1;
            return { code: 'ok', data: { id, organizationId: 1,
              status: scenario.exact, lastErrorCode: scenario.error || (scenario.exact === 'failed' ? 'mail_not_configured' : null),
              sentUtc: scenario.exact === 'sent' ? sentUtc : null,
              deliveryClass: 'operational_test', deliveryMode: scenario.exactMode || 'postmark', version: exactVersion } };
          }
          return { items: [] };
        } });
      controller.setStaff(owner); controller.activate(); await controller.refresh();
      const rows = [...get('#email-operations-table tbody').rows];
      assert.equal(rows.length, 1, scenario.name);
      assert.match(rows[0].textContent, scenario.label, scenario.name);
      assert.equal(Boolean(rows[0].querySelector('button')), scenario.retry, scenario.name);
      const stored = JSON.parse(dom.window.sessionStorage.getItem(key));
      const currentStatus = scenario.exactNewer || scenario.malformedList ? scenario.exact : scenario.listed;
      assert.equal(stored.status, currentStatus, `${scenario.name}: remembered processing state matches the freshest valid snapshot`);
      assert.equal(stored.pending, currentStatus === 'pending' || scenario.error === 'provider_timeout');
      assert.equal(get('#send-test-email').disabled, stored.pending || Boolean(scenario.exactMode), 'pending or conflicting evidence blocks a new test');
      if (scenario.exactMode) {
        assert.equal(stored.versionConflict, true);
        assert.equal(stored.deliveryMode, 'file');
        assert.doesNotMatch(rows[0].textContent, /Provider accepted/);
      }
      assert.equal(stored.operationId, operationId);
      assert.equal(stored.version, scenario.exactNewer || scenario.malformedList ? exactVersion : listedVersion);
      if (currentStatus === 'pending') {
        const beforePoll = exactReads;
        clock.advance(2000); await settle();
        assert.equal(exactReads, beforePoll + 1, 'the newer pending list result continues exact observation');
        const afterPoll = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(afterPoll.version, listedVersion, 'an older subsequent exact response cannot roll remembered state backwards');
        assert.equal(afterPoll.pending, true);
        assert.equal(get('#send-test-email').disabled, true);
      }
      if (scenario.retry) {
        rows[0].querySelector('button').click(); await settle();
        assert.equal(posts.length, 1);
        assert.equal(posts[0].init.body.version, listedVersion, 'retry retains the selected complete list snapshot');
      } else assert.equal(posts.length, 0);
      controller.dispose();
    });
  }
  for (const hold of ['queue', 'audit']) {
    for (const fail of [false, true]) {
      await fixture(async ({ load, get, dom }) => {
        const { createSessionIdentity } = await load('session-identity');
        const { createOperationsController } = await loadOperationsController(load);
        controlledTimers(dom.window);
        const identity = createSessionIdentity(), owner = identity.accept(actor('guarded-reconciliation'));
        const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
        const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
        dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, pending: true, status: 'pending' }));
        let releaseList, releaseUnrelated, rejectUnrelated;
        const list = new Promise(resolve => { releaseList = resolve; });
        const unrelated = new Promise((resolve, reject) => { releaseUnrelated = resolve; rejectUnrelated = reject; });
        const posts = [];
        const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
          announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
            if (init.method === 'POST') { posts.push(path); return committedOperationResult(path); }
            if (path.endsWith('/organizations')) return { data: organizationCatalog };
            if (path.split('?')[0].endsWith('/email-operations')) return list;
            if (path.endsWith('/workflow/queues')) return hold === 'queue' ? unrelated : { items: [] };
            if (path.includes('/staff/audit?')) {
              await unrelated;
              return { code: 'ok', data: { items: [], count: 0, page: 1, pageSize: 25, actors: [], libraries: [] } };
            }
            if (path.includes(`/email-operations/${id}?`)) return { code: 'ok', data: { id, organizationId: 1,
              status: 'failed', lastErrorCode: 'mail_not_configured', deliveryClass: 'operational_test',
              deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } };
            return { items: [] };
          } });
        controller.setStaff(owner); controller.activate(hold === 'audit' ? { section: 'audit' } : undefined);
        const loading = controller.refresh(); await settle();
        const send = get('#send-test-email'), feedback = get('#operations-email-test [data-email-test="result"]');
        assert.equal(send.disabled, true, 'Send is guarded even when the old exact terminal result resolves before the list');
        assert.equal(feedback.hidden, false);
        assert.match(feedback.textContent, /Checking the current test and email log/);
        send.dispatchEvent(new dom.window.Event('click'));
        assert.equal(posts.length, 0);
        if (fail) { rejectUnrelated(new Error('Unrelated read failed')); await settle(); }
        assert.equal(send.disabled, true, 'a fast unrelated failure cannot skip pending email evidence');
        releaseList({ items: [{ id, organizationId: 1, status: 'pending', deliveryClass: 'operational_test',
          deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', canRetry: false }] });
        await settle();
        const duringHold = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(duringHold.operationId, operationId);
        assert.equal(duringHold.version, 'AAAAAAAAAAI=');
        assert.equal(duringHold.pending, true, 'newer pending evidence is consumed before unrelated waits complete');
        assert.equal(send.disabled, true);
        assert.match(feedback.textContent, /queued for processing/);
        send.dispatchEvent(new dom.window.Event('click'));
        assert.equal(posts.length, 0, `${hold}: Send during the held refresh cannot replace the original operation`);
        if (!fail) releaseUnrelated({ items: [] });
        await loading;
        send.dispatchEvent(new dom.window.Event('click'));
        assert.equal(posts.length, 0);
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
        assert.equal(send.disabled, true, 'successful or failed finalization preserves pending safety');
        controller.dispose();
      });
    }
  }
  for (const outcome of ['failed', 'malformed', 'older']) {
    for (const hold of ['queue', 'audit']) {
      for (const fail of [false, true]) {
        await fixture(async ({ load, get, dom }) => {
          const { createSessionIdentity } = await load('session-identity');
          const { createOperationsController } = await loadOperationsController(load);
          controlledTimers(dom.window);
          const identity = createSessionIdentity(), owner = identity.accept(actor('unreadable-reconciliation'));
          const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
          const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
          dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, status: 'failed',
            lastErrorCode: 'mail_not_configured', version: 'AAAAAAAAAAE=', pending: false }));
          let releaseList, releaseUnrelated, rejectUnrelated;
          const list = new Promise(resolve => { releaseList = resolve; });
          const unrelated = new Promise((resolve, reject) => { releaseUnrelated = resolve; rejectUnrelated = reject; });
          const posts = [];
          const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
            announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
              if (init.method === 'POST') { posts.push(path); return committedOperationResult(path); }
              if (path.endsWith('/organizations')) return { data: organizationCatalog };
              if (path.split('?')[0].endsWith('/email-operations')) return list;
              if (path.endsWith('/workflow/queues')) return hold === 'queue' ? unrelated : { items: [] };
              if (path.includes('/staff/audit?')) {
                await unrelated;
                return { code: 'ok', data: { items: [], count: 0, page: 1, pageSize: 25, actors: [], libraries: [] } };
              }
              if (path.includes(`/email-operations/${id}?`)) {
                if (outcome === 'failed') throw Object.assign(new Error('Status unavailable'), { status: 503 });
                return { code: 'ok', data: { id, organizationId: 1, status: 'sent', sentUtc, deliveryMode: 'postmark',
                  version: outcome === 'older' ? 'AAAAAAAAAAA=' : 'unreadable' } };
              }
              return { items: [] };
            } });
          controller.setStaff(owner); controller.activate(hold === 'audit' ? { section: 'audit' } : undefined);
          const loading = controller.refresh(); await settle();
          const send = get('#send-test-email'), feedback = get('#operations-email-test [data-email-test="result"]');
          send.dispatchEvent(new dom.window.Event('click'));
          assert.equal(posts.length, 0, `${outcome}: the held pair cannot release Send`);
          if (fail) { rejectUnrelated(new Error('Unrelated read failed')); await settle(); }
          releaseList({ items: [{ id, organizationId: 1, status: 'pending', deliveryClass: 'operational_test',
            deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', canRetry: false }] });
          await settle();
          assert.equal(send.disabled, true, `${outcome}/${hold}: no usable exact accessor leaves a safe unresolved guard`);
          assert.equal(feedback.hidden, false);
          assert.match(feedback.textContent, /outcome is unconfirmed.*Another test remains blocked/);
          send.dispatchEvent(new dom.window.Event('click'));
          const stored = JSON.parse(dom.window.sessionStorage.getItem(key));
          assert.equal(stored.operationId, operationId);
          assert.equal(stored.status, 'failed', 'an unreadable exact response cannot advance the remembered status');
          assert.equal(stored.version, 'AAAAAAAAAAE=');
          assert.equal(stored.unconfirmed, true);
          assert.equal(posts.length, 0, 'a successful newer list plus unreadable exact status never creates another intent');
          if (!fail) releaseUnrelated({ items: [] });
          await loading;
          send.dispatchEvent(new dom.window.Event('click'));
          assert.equal(posts.length, 0);
          assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
          assert.equal(send.disabled, true, 'successful or failed unrelated completion cannot release the unresolved guard');
          if (!fail) assert.match(get('#email-operations-table').textContent, /Queued/);
          controller.dispose();
        });
      }
    }
  }
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await loadOperationsController(load);
    controlledTimers(dom.window);
    const identity = createSessionIdentity(), owner = identity.accept(actor('refresh-ownership'));
    const id = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const key = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.1`;
    dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, status: 'pending', pending: true }));
    let phase = 0, releaseOldList, releaseNewList, releaseOldQueue;
    const oldList = new Promise(resolve => { releaseOldList = resolve; });
    const newList = new Promise(resolve => { releaseNewList = resolve; });
    const oldQueue = new Promise(resolve => { releaseOldQueue = resolve; });
    const posts = [];
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async (path, init = {}) => {
        if (init.method === 'POST') { posts.push(path); return committedOperationResult(path); }
        if (path.endsWith('/organizations')) return { data: organizationCatalog };
        if (path.split('?')[0].endsWith('/email-operations')) return ++phase === 1 ? oldList : newList;
        if (path.endsWith('/workflow/queues')) return phase === 1 ? oldQueue : { items: [] };
        if (path.includes(`/email-operations/${id}?`)) return { code: 'ok', data: { id, organizationId: 1,
          status: 'failed', lastErrorCode: 'mail_not_configured', deliveryClass: 'operational_test', version: 'AAAAAAAAAAE=' } };
        return { items: [] };
      } });
    controller.setStaff(owner); controller.activate();
    const older = controller.refresh(); await settle();
    const newer = controller.refresh(); await settle();
    releaseOldList({ items: [{ id, organizationId: 1, status: 'pending', deliveryClass: 'operational_test', version: 'AAAAAAAAAAI=' }] });
    releaseOldQueue({ items: [] }); await older;
    const send = get('#send-test-email');
    assert.equal(send.disabled, true, 'an older finally cannot clear the newer refresh guard');
    assert.match(get('#operations-email-test [data-email-test="result"]').textContent, /Checking the current test and email log/);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).version, 'AAAAAAAAAAE=', 'a superseded list cannot update current operation state');
    send.dispatchEvent(new dom.window.Event('click')); assert.equal(posts.length, 0);
    releaseNewList({ items: [{ id, organizationId: 1, status: 'pending', deliveryClass: 'operational_test', version: 'AAAAAAAAAAM=' }] });
    await newer;
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).version, 'AAAAAAAAAAM=');
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
    assert.equal(send.disabled, true);
    assert.equal(posts.length, 0);
    controller.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createSessionIdentity } = await load('session-identity');
    const { createOperationsController } = await load('operations-controller');
    const identity = createSessionIdentity(), owner = identity.accept(actor('request-reference'));
    const operationReference = '9007199254740993', operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const recoveryKey = `asap.staff.email-test.${encodeURIComponent(identity.actor().key)}.3`;
    const recovery = JSON.stringify({ operationId, id: '9007199254740995', pending: true, status: 'pending' });
    dom.window.sessionStorage.setItem(recoveryKey, recovery);
    const blockedTest = new Promise(() => {}), calls = [], routes = [], scopeChanges = [];
    let release;
    const heldHistory = new Promise(resolve => { release = resolve; });
    const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
      announce() {}, onScopeChange: () => scopeChanges.push(controller.currentScope()), onReceipt() {}, clearReceipt() {},
      onRouteChange: route => routes.push(route), request: async (path, init = {}) => {
        calls.push({ path, init });
        if (path.includes('/email-operations/test-context') || path.includes('/email-operations/9007199254740995?')) return blockedTest;
        return heldHistory;
      } });
    controller.setStaff(owner);
    controller.activate({ section: 'email', testScope: '3', runScope: '2', email: {
      scope: 'system', search: 'old filter', status: 'failed', type: 'operational_test',
      from: '2026-10-01', through: '2026-10-31', sort: 'oldest', page: 6, reference: '7'
    } });
    await settle();
    const callsBefore = calls.length, scopesBefore = scopeChanges.length;
    const opening = controller.openEmailReference({ operationReference, operationsScope: '2' });
    assert.equal(document.activeElement, get('#email-operations-table'), 'accepted reference entry focuses the stable destination before reads settle');
    assert.deepEqual(controller.currentRoute().email, { scope: '2', status: '', type: '', from: '', through: '', sort: 'newest', reference: operationReference, page: 1 });
    assert.equal(controller.currentRoute().testScope, '3'); assert.equal(controller.currentRoute().runScope, '2');
    assert.equal(controller.currentScope(), '3', 'reference browsing retains the original action readiness scope');
    assert.equal(scopeChanges.length, scopesBefore);
    assert.equal(dom.window.sessionStorage.getItem(recoveryKey), recovery, 'reference entry cannot rebind or retire exact test recovery');
    const onlyRead = calls.slice(callsBefore);
    assert.equal(onlyRead.length, 1, 'the narrow entry does not require saved-test context, exact recovery, queue, or provider readiness');
    const query = new URL(onlyRead[0].path, 'https://localhost').searchParams;
    assert.equal(query.get('reference'), operationReference); assert.equal(query.get('scope'), '2');
    assert.equal(query.get('page'), '1'); assert.equal(query.get('pageSize'), '25');
    assert.equal(routes.at(-1).section, 'email');
    get('#email-search').focus();
    release(emailHistoryPage({ items: [{ id: operationReference, status: 'suppressed', deliveryClass: 'business_event',
      suppressionReason: 'recipient_domain_not_allowed' }] }, onlyRead[0].path));
    assert.equal(await opening, true, 'held unrelated saved-test reads do not block reference history');
    assert.equal(document.activeElement, get('#email-search'), 'completion respects deliberate user focus movement');
    assert.equal(get('#email-reference-context').hidden, false);
    assert.match(get('#email-reference-value').textContent, new RegExp(operationReference));
    assert.equal(dom.window.sessionStorage.getItem(recoveryKey), recovery);
    assert.equal(calls.filter(call => call.init.method === 'POST').length, 0);
    controller.dispose();
  });
  for (const role of ['staff', 'admin', 'super_admin']) {
    await fixture(async ({ load, get }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await load('operations-controller');
      const identity = createSessionIdentity(), owner = identity.accept({ ...actor(`reference-${role}`), role, organizationId: role === 'super_admin' ? 1 : 2 });
      const calls = [];
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async path => {
          calls.push(path);
          if (path.includes('/test-context')) return new Promise(() => {});
          return emailHistoryPage({ items: [] }, path);
        } });
      controller.setStaff(owner); controller.activate(); await settle();
      for (const invalid of [
        null, undefined, [], '9007199254740993',
        { operationReference: 9007199254740993, operationsScope: '2' },
        ...['0', '01', '-1', '1e3', '+1', '9223372036854775808'].map(operationReference => ({ operationReference, operationsScope: '2' })),
        ...[2, '1', 'system', 'all', '02', '2.0', '2147483648'].map(operationsScope => ({ operationReference: '1', operationsScope }))
      ]) {
        const before = calls.length, route = controller.currentRoute();
        assert.equal(await controller.openEmailReference(invalid), false);
        assert.equal(calls.length, before); assert.deepEqual(controller.currentRoute(), route);
      }
      const before = calls.length;
      assert.equal(await controller.openEmailReference({ operationReference: '9223372036854775807', operationsScope: '2' }), role !== 'staff');
      assert.equal(calls.length - before, role === 'staff' ? 0 : 1);
      assert.equal(await controller.openEmailReference({ operationReference: '1', operationsScope: '3' }), role === 'super_admin');
      controller.deactivate();
      const inactiveReads = calls.length;
      assert.equal(await controller.openEmailReference({ operationReference: '1', operationsScope: '2' }), false);
      assert.equal(calls.length, inactiveReads);
      controller.dispose();
    });
  }
  for (const retirement of ['query', 'epoch']) {
    await fixture(async ({ load, get }) => {
      const { createSessionIdentity } = await load('session-identity');
      const { createOperationsController } = await load('operations-controller');
      const identity = createSessionIdentity(), staff = actor('same-reference-identity');
      let owner = identity.accept(staff), release, oldPath;
      const held = new Promise(resolve => { release = resolve; });
      const controller = createOperationsController({ root: get('#operations-view'), sessionIdentity: identity,
        announce() {}, onScopeChange() {}, onReceipt() {}, clearReceipt() {}, request: async path => {
          if (path.includes('/test-context')) return new Promise(() => {});
          if (new URL(path, 'https://localhost').searchParams.get('reference') === '9007199254740993') { oldPath = path; return held; }
          return emailHistoryPage({ items: [{ id: '9007199254740995', status: 'sent', sentUtc, deliveryClass: 'business_event' }] }, path);
        } });
      controller.setStaff(owner); controller.activate();
      const stale = controller.openEmailReference({ operationReference: '9007199254740993', operationsScope: '2' });
      if (retirement === 'epoch') {
        identity.clear(); controller.signedOut(); owner = identity.accept({ ...staff });
        controller.setStaff(owner); controller.activate();
      }
      assert.equal(await controller.openEmailReference({ operationReference: '9007199254740995', operationsScope: '2' }), true);
      get('#email-search').focus();
      release(emailHistoryPage({ items: [{ id: '9007199254740993', status: 'sent', sentUtc, deliveryClass: 'business_event' }] }, oldPath));
      assert.equal(await stale, false);
      assert.doesNotMatch(get('#email-operations-table').textContent, /9007199254740993/);
      assert.match(get('#email-operations-table').textContent, /9007199254740995/);
      assert.equal(document.activeElement, get('#email-search'));
      controller.dispose();
    });
  }
  console.log('Operations controller: canonical command outcomes, exact recovery and request-reference entry passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
