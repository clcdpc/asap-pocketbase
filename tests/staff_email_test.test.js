const assert = require('node:assert/strict');
const { fixture: staffFixture } = require('./helpers/staff-controller.cjs');
const fixture = journey => staffFixture(async ({ load, ...env }) => {
  const loadFixture = async name => {
    const module = await load(name);
    if (name !== 'email-test') return module;
    return { ...module, createEmailTestController(options) {
      if (!options.request) return module.createEmailTestController(options);
      return module.createEmailTestController({ ...options, request: async (path, init) => {
        const result = await options.request(path, init);
        const operationId = new URL(path, 'https://localhost').searchParams.get('operationId');
        return operationId && result?.data ? { ...result, data: { operationId,
          ...(init?.method !== 'POST' && { deliveryClass: 'operational_test' }), ...result.data } } : result;
      } });
    } };
  };
  return journey({ ...env, load: loadFixture });
});
const settle = async () => { for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const fingerprint = 'A'.repeat(64);
const saved = organizationId => ({ code: 'ok', data: { organizationId, scopeName: `<Library ${organizationId}>`,
  fromAddress: 'saved@example.org', fromName: 'Saved sender', recipient: 'primary@example.org',
  deliveryMode: 'postmark', state: 'ready', blockingReason: null, configurationVersion: fingerprint } });
const accepted = { code: 'queued', data: { id: '9007199254740993', code: null, version: 'AAAAAAAAAAE=', dispatchDelayed: false } };
const sentUtc = '2026-11-01T06:01:00Z';
const notFound = () => Object.assign(new Error('No recorded test'), { status: 404, response: { code: 'not_found' } });
function controlledTimers(window) {
  let now = 0, sequence = 0;
  const timers = new Map();
  window.setTimeout = (callback, delay = 0) => {
    const id = ++sequence;
    timers.set(id, { callback, at: now + delay });
    return id;
  };
  window.clearTimeout = id => timers.delete(id);
  return { advance(milliseconds) {
    const target = now + milliseconds;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((left, right) => left[1].at - right[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.at; timers.delete(id); timer.callback();
    }
    now = target;
  } };
}
const recoveryFixture = journey => fixture(async environment => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try { await journey({ ...environment, advance: milliseconds => { now += milliseconds; } }); }
  finally { Date.now = originalNow; }
});

(async () => {
  for (const scenario of ['confirmed suppression', 'wrong row', 'conflicting provisional suppression']) await fixture(async ({ load, get, dom }) => {
    const wrongRow = scenario === 'wrong row';
    const { createEmailTestController } = await load('email-test');
    const value = { ownerKey: 'wrong-suppression-row', organizationId: 2, active: true, ready: true };
    const root = get('#settings-email-test'), send = root.querySelector('[data-email-test="send"]');
    const key = 'asap.staff.email-test.wrong-suppression-row.2';
    const lookup = deferred(), reads = [], posts = [];
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init) => {
      const url = new URL(path, 'https://localhost');
      if (url.pathname.endsWith('/test-context')) return saved(2);
      if (init?.method === 'POST') {
        posts.push(url.searchParams.get('operationId'));
        return { code: 'suppressed', data: { ...accepted.data, id: '99', code: 'recipient_domain_not_allowed' } };
      }
      assert.equal(url.searchParams.get('operationId'), posts[0]);
      reads.push(url.pathname.split('/').at(-1));
      if (wrongRow && url.pathname.endsWith('/99')) throw notFound();
      return lookup.promise;
    } });
    controller.sync(); await settle(); await controller.send(); await settle();
    assert.deepEqual(reads, wrongRow ? ['99', 'test'] : ['99']);
    assert.equal(send.disabled, true, 'suppression has to be verified before another test can be sent');
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, true);
    await controller.send();
    lookup.resolve({ code: 'ok', data: { organizationId: 2, deliveryMode: 'postmark', ...(wrongRow
      ? { id: '71', status: 'failed', lastErrorCode: 'provider_timeout', version: 'AAAAAAAAAAI=' }
      : scenario === 'conflicting provisional suppression'
        ? { id: '99', status: 'sent', sentUtc, version: 'AAAAAAAAAAE=' }
        : { id: '99', status: 'suppressed', suppressionReason: 'recipient_domain_not_allowed', version: 'AAAAAAAAAAE=' }) } });
    await settle();
    const record = JSON.parse(dom.window.sessionStorage.getItem(key));
    assert.equal(record.id, wrongRow ? '71' : '99'); assert.equal(record.operationId, posts[0]);
    assert.equal(send.disabled, wrongRow);
    if (wrongRow) {
      assert.equal(record.lastErrorCode, 'provider_timeout');
      await controller.send();
    } else if (scenario === 'conflicting provisional suppression') {
      assert.equal(record.status, 'sent');
      assert.equal(record.provisional, undefined);
      await controller.refresh();
      assert.equal(send.disabled, false);
    } else assert.match(root.querySelector('[data-email-test="result"]').textContent, /blocked by this environment/);
    assert.equal(posts.length, 1);
    controller.dispose();
  });
  for (const failure of ['lost acknowledgement', 'wrong row ID']) await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const root = get('#operations-email-test'), send = root.querySelector('[data-email-test="send"]');
    const value = { ownerKey: 'intent-recovery', organizationId: 2, active: true, ready: true };
    const key = 'asap.staff.email-test.intent-recovery.2';
    let operationId, posts = 0, echo = false;
    const reads = [];
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init) => {
      const url = new URL(path, 'https://localhost');
      if (path.includes('/test-context')) return saved(2);
      if (init?.method === 'POST') {
        posts++; operationId = url.searchParams.get('operationId');
        if (failure === 'lost acknowledgement') throw Object.assign(new Error('Lost response'), { status: 503 });
        return { ...accepted, data: { ...accepted.data, id: '99', version: 'AAAAAAAAAAM=' } };
      }
      reads.push(url.pathname.split('/').at(-1));
      assert.equal(url.searchParams.get('operationId'), operationId);
      if (url.pathname.endsWith('/99')) throw notFound();
      return { code: 'ok', data: { id: '71', organizationId: 2, status: 'sent', sentUtc,
        deliveryMode: 'postmark', version: 'AAAAAAAAAAI=', operationId: echo ? operationId : undefined } };
    } });
    controller.sync(); await settle(); await controller.send(); await settle();
    if (failure === 'lost acknowledgement') await controller.refresh();
    assert.equal(send.disabled, true, 'unbound status cannot settle a request');
    const unresolved = JSON.parse(dom.window.sessionStorage.getItem(key));
    assert.equal(unresolved.id, failure === 'wrong row ID' ? '99' : null);
    assert.equal(unresolved.operationId, operationId);
    await controller.send(); assert.equal(posts, 1);
    echo = true;
    if (failure === 'wrong row ID') {
      const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
      prototype.setItem = function (name, value) {
        if (name === key && JSON.parse(value).id === '71') throw new Error('Write unavailable');
        return setItem.call(this, name, value);
      };
      try {
        await controller.refresh();
        assert.equal(send.disabled, true);
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).id, '99');
      } finally { prototype.setItem = setItem; }
    }
    await controller.refresh();
    const recovered = JSON.parse(dom.window.sessionStorage.getItem(key));
    assert.equal(recovered.id, '71');
    assert.equal(recovered.operationId, operationId);
    assert.equal(recovered.status, 'sent');
    assert.equal(recovered.version, 'AAAAAAAAAAI=', 'the wrong row version cannot fence the original row');
    assert.equal(send.disabled, false);
    assert.deepEqual(reads, failure === 'wrong row ID' ? ['99', 'test', '99', 'test', '99', 'test'] : ['test', 'test']);
    assert.equal(posts, 1);
    controller.dispose();
  });
  for (const failure of ['provider_timeout', 'unavailable']) await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const root = get('#operations-email-test'), send = root.querySelector('[data-email-test="send"]');
    const value = { ownerKey: 'unsaved-observation', organizationId: 2, active: true, ready: true };
    const key = 'asap.staff.email-test.unsaved-observation.2';
    const original = { operationId: '130e5f99-b59c-4e39-9718-bec1e7e5d94d', id: accepted.data.id,
      status: 'failed', lastErrorCode: 'mail_not_configured', version: 'AAAAAAAAAAE=', pending: false };
    const storage = dom.window.sessionStorage;
    storage.setItem(key, JSON.stringify(original));
    let changed = false, posts = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init) => {
      if (path.includes('/test-context')) return saved(2);
      if (init?.method === 'POST') { posts++; return accepted; }
      if (changed && failure === 'unavailable') throw Object.assign(new Error('Unavailable'), { status: 503 });
      return { code: 'ok', data: { ...original, organizationId: 2,
        ...(changed ? { version: 'AAAAAAAAAAI=', lastErrorCode: failure } : {}) } };
    } });
    controller.sync(); await settle();
    assert.equal(send.disabled, false);
    const prototype = dom.window.Storage.prototype, setItem = prototype.setItem;
    prototype.setItem = function (name, value) {
      if (name === key && (JSON.parse(value).pending || JSON.parse(value).unconfirmed)) throw new Error('Write unavailable');
      return setItem.call(this, name, value);
    };
    try {
      changed = true; await controller.refresh();
      assert.equal(controller.retainForDeparture(), false);
      await controller.send();
      assert.equal(send.disabled, true);
      assert.equal(posts, 0);
      assert.equal(JSON.parse(storage.getItem(key)).lastErrorCode, original.lastErrorCode);
    } finally { prototype.setItem = setItem; }
    assert.equal(controller.retainForDeparture(), true);
    const retained = JSON.parse(storage.getItem(key));
    assert.equal(retained.operationId, original.operationId);
    assert.equal(retained.lastErrorCode, failure === 'unavailable' ? original.lastErrorCode : failure);
    assert.ok(retained.pending || retained.unconfirmed);
    controller.dispose();
  });
  for (const failure of ['older version', 'wrong intent', 'missing intent']) await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const root = get('#operations-email-test'), send = root.querySelector('[data-email-test="send"]');
    const value = { ownerKey: 'receipt-order', organizationId: 2, active: true, ready: true };
    const key = 'asap.staff.email-test.receipt-order.2';
    let bound, posts = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init) => {
      const url = new URL(path, 'https://localhost');
      if (path.includes('/test-context')) return saved(2);
      if (init?.method === 'POST') {
        posts++; bound = url.searchParams.get('operationId');
        return { ...accepted, data: { ...accepted.data, version: 'AAAAAAAAAAI=' } };
      }
      assert.equal(url.searchParams.get('operationId'), bound, 'by-row reads also bind to the original intent');
      return { code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc, deliveryMode: 'postmark',
        operationId: failure === 'older version' ? bound : failure === 'wrong intent' ? '130e5f99-b59c-4e39-9718-bec1e7e5d94d' : undefined,
        version: failure === 'older version' ? 'AAAAAAAAAAE=' : 'AAAAAAAAAAM=' } };
    } });
    controller.sync(); await settle(); await controller.send(); await settle();
    assert.equal(send.disabled, true);
    const record = JSON.parse(dom.window.sessionStorage.getItem(key));
    assert.equal(record.operationId, bound);
    assert.equal(record.version, 'AAAAAAAAAAI=');
    await controller.send(); assert.equal(posts, 1);
    controller.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const key = 'asap.staff.email-test.late-receipt.2', receipt = deferred();
    let sourceActive = true, destinationActive = false;
    const context = { ownerKey: 'late-receipt', organizationId: 2, ready: true };
    const source = createEmailTestController({ root: get('#operations-email-test'), context: () => ({ ...context, active: sourceActive }),
      request: async path => path.includes('/test-context') ? saved(2) : receipt.promise });
    const destination = createEmailTestController({ root: get('#settings-email-test'), context: () => ({ ...context, active: destinationActive }),
      request: async path => path.includes('/test-context') ? saved(2) : { code: 'ok', data: { id: accepted.data.id,
        organizationId: 2, status: 'failed', lastErrorCode: 'provider_timeout', version: 'AAAAAAAAAAI=' } } });
    source.sync(); await settle();
    const sending = source.send(); await settle();
    sourceActive = false; source.invalidate(); destinationActive = true; destination.sync(); await settle();
    const storage = dom.window.sessionStorage, reviewed = storage.getItem(key);
    assert.equal(JSON.parse(reviewed).lastErrorCode, 'provider_timeout');
    receipt.resolve(accepted); await sending;
    assert.equal(storage.getItem(key), reviewed, 'a late acknowledgement cannot overwrite newer exact evidence');
    source.dispose(); destination.dispose();
  });
  for (const patch of [{ version: 'unreadable' }, { code: undefined }, { code: ' ' }, { operationId: undefined },
    { operationId: '130e5f99-b59c-4e39-9718-bec1e7e5d94d' }]) {
    await fixture(async ({ load, get, dom }) => {
      const { createEmailTestController } = await load('email-test');
      const root = get('#operations-email-test'), send = root.querySelector('[data-email-test="send"]');
      const value = { ownerKey: 'malformed-receipt', organizationId: 2, active: true, ready: true };
      const posts = [], reads = [];
      const exact = { organizationId: 2, id: accepted.data.id, status: 'suppressed', version: 'AAAAAAAAAAE=' };
      const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        const operationId = new URL(path, 'https://localhost').searchParams.get('operationId');
        if (init.method === 'POST') {
          posts.push(operationId);
          return { code: 'suppressed', data: { ...accepted.data, code: 'mail_not_configured', ...patch } };
        }
        reads.push(operationId);
        return { code: 'ok', data: exact };
      } });
      controller.sync(); await settle(); await controller.send();
      const key = 'asap.staff.email-test.malformed-receipt.2';
      const unresolved = JSON.parse(dom.window.sessionStorage.getItem(key));
      assert.equal(unresolved.id, null);
      assert.equal(unresolved.pending, true);
      assert.equal(send.disabled, true);
      for (const reason of [undefined, null, '  ']) {
        exact.suppressionReason = reason;
        await controller.refresh();
        assert.equal(send.disabled, true, 'an exact suppression without a reason cannot settle the test');
        const retained = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(retained.operationId, unresolved.operationId);
        assert.equal(retained.id, null);
        assert.equal(retained.pending, true);
        await controller.send();
      }
      assert.deepEqual(posts, [unresolved.operationId]);
      exact.suppressionReason = 'mail_not_configured';
      await controller.refresh();
      assert.deepEqual(reads, Array(4).fill(unresolved.operationId), 'every review looks up the submission by its original UUID');
      assert.equal(send.disabled, false);
      controller.dispose();
    });
  }
  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const root = get('#operations-email-test'), send = root.querySelector('[data-email-test="send"]');
    const value = { ownerKey: 'missing-sent-date', organizationId: 2, active: true, ready: true };
    const key = 'asap.staff.email-test.missing-sent-date.2';
    const previous = { operationId: '130e5f99-b59c-4e39-9718-bec1e7e5d94d', id: accepted.data.id,
      status: 'failed', lastErrorCode: 'provider_timeout', version: 'AAAAAAAAAAE=', pending: true };
    dom.window.sessionStorage.setItem(key, JSON.stringify(previous));
    const exact = { id: previous.id, organizationId: 2, status: 'sent', deliveryMode: 'postmark', version: 'AAAAAAAAAAI=' };
    let posts = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
      if (path.includes('/test-context')) return saved(2);
      if (init.method === 'POST') { posts++; return accepted; }
      return { code: 'ok', data: exact };
    } });
    controller.sync(); await settle();
    for (const timestamp of [undefined, null, 'unreadable', '0', '2026-02-30T06:01:00Z']) {
      exact.sentUtc = timestamp;
      await controller.refresh();
      assert.equal(send.disabled, true);
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).version, previous.version);
      await controller.send();
      assert.equal(posts, 0);
    }
    exact.sentUtc = sentUtc;
    exact.lastErrorCode = 'provider_timeout';
    await controller.refresh();
    assert.equal(send.disabled, true, 'a contradictory sent result cannot clear delivery uncertainty');
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).version, previous.version);
    await controller.send();
    assert.equal(posts, 0);
    exact.lastErrorCode = null;
    for (const deliveryClass of ['business_event', null]) {
      exact.deliveryClass = deliveryClass;
      await controller.refresh();
      assert.equal(send.disabled, true, 'a non-test row cannot resolve the original request');
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).version, previous.version);
      await controller.send();
      assert.equal(posts, 0);
    }
    exact.deliveryClass = 'operational_test';
    await controller.refresh();
    assert.equal(send.disabled, false);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).version, exact.version);
    controller.dispose();
  });
  for (const fullStorage of [false, true]) await fixture(async ({ load, get, dom }) => {
    const { loadStaffSession } = await load('http'), { createEmailTestController } = await load('email-test');
    const root = get('#operations-email-test'), button = root.querySelector('[data-email-test="send"]');
    const owner = { id: '7', tenantId: 'tenant', authenticationEmail: 'staff@example.org', role: 'admin', organizationId: 2 };
    const value = { active: true, ready: true, ownerKey: 'staff', version: 'v1', organizationId: 2 };
    const storage = dom.window.sessionStorage;
    let sessionUnavailable = false, posts = 0, submitted = 0;
    global.fetch = async (path, init) => {
      if (path === '/api/asap/staff/session') {
        if (sessionUnavailable) {
          if (fullStorage) {
            let low = 0, high = 5_000_000;
            while (low < high) {
              const size = Math.ceil((low + high) / 2);
              try { storage.setItem('fixture-filler', 'x'.repeat(size)); low = size; }
              catch (error) { assert.equal(error.name, 'QuotaExceededError'); high = size - 1; }
            }
            assert.throws(() => storage.setItem('new-key', 'x'), { name: 'QuotaExceededError' });
          }
          return Response.json({}, { status: 503 });
        }
        return Response.json({
          authenticated: true, accessAllowed: true, staff: owner, antiforgeryToken: 'fixture' });
      }
      if (path.includes('/test-context')) return Response.json(saved(2));
      assert.equal(init.method, 'POST');
      posts++;
      return Response.json({}, { status: 503 });
    };
    await loadStaffSession();
    const options = { root, context: () => value, onSubmitted: () => submitted++ };
    let controller = createEmailTestController(options);
    controller.sync(); await settle();
    assert.equal(button.disabled, false);
    sessionUnavailable = true;
    await controller.send();
    assert.equal(posts, 0);
    assert.equal(submitted, 0);
    assert.equal(button.disabled, false);
    const key = 'asap.staff.email-test.staff.2';
    assert.equal(JSON.parse(storage.getItem(key)).pending, false);
    sessionUnavailable = false;
    controller.dispose();
    controller = createEmailTestController(options); controller.sync(); await settle();
    assert.equal(button.disabled, false, 'reload keeps a preflight failure settled even when storage was full');
    await controller.send();
    assert.equal(posts, 1);
    assert.equal(submitted, 1);
    assert.equal(button.disabled, true);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, true);
    controller.dispose();
  });
  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController, emailTestStatusMessage } = await load('email-test');
    const clock = controlledTimers(dom.window);
    let value = { ownerKey: 'actor-a', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const calls = [], posts = [], pendingPost = deferred();
    const root = get('#settings-email-test');
    const button = root.querySelector('[data-email-test="send"]');
    const result = root.querySelector('[data-email-test="result"]');
    let status = { id: '9007199254740993', organizationId: 2, status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' };
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
      calls.push({ path, init });
      if (init.method === 'POST') { posts.push({ path, init }); return pendingPost.promise; }
      if (path.includes('/test-context')) return saved(Number(new URL(path, 'https://localhost').searchParams.get('organizationId')));
      return { code: 'ok', data: status };
    } });
    assert.equal(button.disabled, true);
    controller.sync(); await settle();
    assert.equal(button.disabled, false);
    assert.match(root.textContent, /<Library 2>/);
    assert.equal(root.querySelector('Library'), null, 'saved runtime scope text cannot create markup');
    assert.match(root.textContent, /Saved sender <saved@example.org>/);
    assert.match(root.textContent, /primary@example.org/);
    value = { ...value, dirty: true }; controller.sync();
    assert.equal(button.disabled, true);
    assert.match(result.textContent, /Save or discard/);
    await controller.send(); assert.equal(posts.length, 0, 'dirty settings cannot queue a test');
    value = { ...value, dirty: false }; controller.sync();
    const sending = controller.send();
    button.click();
    assert.equal(posts.length, 1, 'double activation creates one request');
    assert.deepEqual(posts[0].init.body, { configurationVersion: fingerprint, intendedDeliveryMode: 'postmark' });
    assert.equal(new URL(posts[0].path, 'https://localhost').searchParams.get('organizationId'), '2');
    assert.match(result.textContent, /Requesting test email/);
    pendingPost.resolve(accepted); await sending; await settle();
    assert.match(result.textContent, /queued for processing.*Email operations/);
    assert.doesNotMatch(result.textContent, /delivered to|received in/i);
    assert.match(result.textContent, /9007199254740993/);
    assert.equal(posts.length, 1);
    assert.equal(button.disabled, false);
    assert.ok(calls.some(call => call.path.startsWith('/api/asap/staff/email-operations/9007199254740993?organizationId=2&operationId=')));
    assert.equal(root.querySelector('[data-email-test="refresh"]'), null);
    assert.equal(root.querySelector('[data-email-test="retire"]'), null, 'Settings routes detailed recovery to Operations');
    clock.advance(5999);
    assert.match(result.textContent, /queued for processing.*Email operations/, 'the acknowledgement remains until its explicit expiry');
    clock.advance(1);
    assert.equal(result.hidden, true, 'the routine submission acknowledgement is brief');
    assert.equal(result.textContent, '');
    status = { ...status, deliveryMode: 'file' };
    await controller.refresh();
    assert.match(result.textContent, /outcome is unconfirmed/);
    assert.equal(button.disabled, true, 'equal versions cannot disagree about live delivery');
    status.version = 'AAAAAAAAAAI=';
    await controller.refresh();
    assert.match(result.textContent, /local test message.*No email was sent/);
    const failures = ['provider_timeout', 'provider_cancelled', 'transport_failure', 'ambiguous_expired_lease', 'provider-timeout'];
    for (const [index, code] of failures.entries()) {
      status = { ...status, status: 'failed', sentUtc: null, lastErrorCode: code, version: Buffer.from([0, 0, 0, 0, 0, 0, 0, index + 3]).toString('base64') };
      await controller.refresh();
      assert.match(result.textContent, /Acceptance is unconfirmed/);
      assert.equal(button.disabled, true, 'an uncertain provider outcome cannot silently authorize a fresh test');
      await controller.send();
      assert.equal(posts.length, 1, 'ambiguous provider results prevent a second test POST');
    }
    assert.match(emailTestStatusMessage({ id: '1', status: 'sent', deliveryMode: 'unknown' }), /unverified/);
    controller.dispose();
  });

  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    let value = { ownerKey: 'actor-b', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const root = get('#operations-email-test'), calls = [], pending = deferred();
    let fail = true;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
      calls.push({ path, init });
      if (path.includes('/test-context')) return saved(value.organizationId);
      if (init.method === 'POST') return pending.promise;
      if (fail) throw Object.assign(new Error('not yet visible'), { status: 404 });
      return { code: 'ok', data: { id: '9223372036854775807', organizationId: 2, status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } };
    } });
    controller.sync(); await settle();
    const sending = controller.send();
    value = { ...value, organizationId: 3 }; controller.sync(); await settle();
    pending.reject(new Error('lost acknowledgement')); await sending;
    assert.doesNotMatch(root.textContent, /lost acknowledgement|actor-b/);
    value = { ...value, organizationId: 2 }; controller.sync(); await settle();
    assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
    assert.ok(calls.some(call => /\/email-operations\/test\?organizationId=2&operationId=/.test(call.path)),
      'a lost acknowledgement is recovered by the original click ID, without POST replay');
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    assert.match(root.querySelector('[data-email-test="result"]').textContent, /unconfirmed/);
    const stored = [...Array(dom.window.sessionStorage.length)].map((_, index) =>
      JSON.parse(dom.window.sessionStorage.getItem(dom.window.sessionStorage.key(index)))).find(row => row.operationId);
    assert.equal(stored.pending, true);
    fail = false; await controller.refresh();
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, false);
    assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
    controller.dispose();
  });

  await fixture(async ({ load, get }) => {
    const { createEmailTestController } = await load('email-test');
    let value = { ownerKey: 'capture-actor', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const root = get('#settings-email-test'), pending = deferred();
    let requestCount = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async () => {
      requestCount += 1;
      return requestCount === 1 ? pending.promise : { ...saved(2), data: { ...saved(2).data,
        state: 'blocked', deliveryMode: 'file', blockingReason: 'live_delivery_disabled' } };
    } });
    controller.sync();
    value = { ...value, dirty: true }; controller.sync();
    pending.resolve(saved(2)); await settle();
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    value = { ...value, dirty: false }; controller.sync(); await settle();
    assert.equal(requestCount, 2, 'discarding edits restarts an aborted saved-context load');
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    assert.match(root.textContent, /Live email sending is disabled/);
    value = { ...value, active: false }; controller.sync();
    controller.dispose();
  });
  for (const status of [200, 400, 409]) {
    await fixture(async ({ load, get }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: `ack-${status}`, organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
      const root = get('#settings-email-test');
      let posts = 0, observations = 0;
      const options = { root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') {
          posts += 1;
          throw Object.assign(new Error('Controlled acknowledgement'), { status,
            responseReceived: status >= 400, outcomeUnknown: status === 200, response: { code: 'email_test_configuration_changed' } });
        }
        observations += 1;
        throw Object.assign(new Error('No recorded reference yet'), { status: 404 });
      } };
      const controller = createEmailTestController(options);
      controller.sync(); await settle(); await controller.send();
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      if (status !== 409) assert.match(root.textContent, /outcome is unconfirmed/);
      else assert.match(root.textContent, /configuration|account changed/);
      controller.dispose();
      const restored = createEmailTestController(options); restored.sync(); await settle();
      assert.equal(posts, 1);
      assert.equal(observations, status !== 409 ? 1 : 0,
        'only an uncertain acknowledgement needs by-click observation; a definite rejection is never relabeled unknown');
      if (status !== 409) {
        await restored.send(); assert.equal(posts, 1);
        assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      }
      restored.dispose();
    });
  }
  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    let value = { ownerKey: 'bounded-observer', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const clock = controlledTimers(dom.window);
    const root = get('#settings-email-test'), paused = deferred();
    let posts = 0, observations = 0;
    const controller = createEmailTestController({ root, context: () => value, observationLimit: 0,
      request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') { posts += 1; return accepted; }
        observations += 1;
        if (observations === 2) return paused.promise;
        return { code: 'ok', data: { id: accepted.data.id, organizationId: 2,
          status: observations === 1 ? 'pending' : 'sent', sentUtc: observations === 1 ? null : sentUtc,
          deliveryMode: 'postmark', version: observations === 1 ? 'AAAAAAAAAAE=' : 'AAAAAAAAAAI=' } };
      } });
    controller.sync(); await settle(); await controller.send(); await settle();
    clock.advance(6000);
    assert.match(root.querySelector('[data-email-test="result"]').textContent, /queued for processing.*View email operations.*Reference/);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    clock.advance(60000); await settle();
    assert.equal(observations, 1, 'the automatic observer stops at its deadline without requesting another message');
    const manual = controller.refresh();
    value = { ...value, active: false }; controller.sync();
    paused.resolve({ code: 'ok', data: { id: accepted.data.id, organizationId: 2,
      status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAI=' } });
    await manual;
    assert.doesNotMatch(root.textContent, /email service accepted/, 'panel exit retires an in-flight status reply');
    value = { ...value, active: true }; controller.sync(); await settle();
    assert.equal(root.querySelector('[data-email-test="result"]').hidden, true, 'restored routine success belongs in the log');
    clock.advance(60000); await settle();
    assert.equal(observations, 3, 'a terminal result stops automatic observation');
    assert.equal(posts, 1, 'manual status refresh and panel restoration never POST the accepted intent again');
    controller.dispose();
  });
  for (const receipt of ['lost', 'provisional', 'old queued', 'old suppressed']) await recoveryFixture(async ({ load, get, dom, advance }) => {
    const { createEmailTestController } = await load('email-test');
    const value = { ownerKey: 'never-recorded', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const root = get('#operations-email-test'), posts = [], lookups = [];
    const options = { root, context: () => value, request: async (path, init = {}) => {
      if (path.includes('/test-context')) return saved(2);
      if (init.method === 'POST') {
        posts.push(path);
        if (receipt !== 'lost') return { ...accepted, data: { ...accepted.data, id: '99' } };
        throw new Error('Submission never reached the server');
      }
      lookups.push(path);
      throw notFound();
    } };
    let controller = createEmailTestController(options);
    controller.sync(); await settle(); await controller.send();
    const storageKey = 'asap.staff.email-test.never-recorded.2';
    const original = JSON.parse(dom.window.sessionStorage.getItem(storageKey));
    assert.equal(original.pending, true);
    assert.ok(posts[0].includes(original.operationId));
    await controller.refresh();
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    if (receipt.startsWith('old ')) {
      const legacy = JSON.parse(dom.window.sessionStorage.getItem(storageKey));
      delete legacy.provisional;
      if (receipt === 'old suppressed') {
        delete legacy.version;
        legacy.status = 'suppressed';
        legacy.pending = false;
      }
      dom.window.sessionStorage.setItem(storageKey, JSON.stringify(legacy));
    }
    controller.dispose();
    controller = createEmailTestController(options); controller.sync(); await settle();
    assert.ok(lookups.every(path => path.includes(original.operationId)), 'recreation reconciles the original intent');
    const retire = root.querySelector('[data-email-test="retire"]');
    assert.ok(retire, 'the supported UI must offer explicit retirement after authoritative absence checks');
    assert.equal(retire.hidden, true, 'a single 404 after recreation is insufficient');
    advance(60001); await controller.refresh();
    assert.equal(retire.hidden, false);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    assert.match(root.textContent, /delayed request|may still arrive/i);
    const readsBeforeRetirement = lookups.length;
    retire.click(); await settle();
    const finalReads = lookups.slice(readsBeforeRetirement).map(path => new URL(path, 'https://localhost').pathname.split('/').at(-1));
    assert.deepEqual(finalReads, receipt === 'lost' ? ['test'] : ['99', 'test'], 'retirement performs a final authoritative lookup');
    assert.equal(posts.length, 1, 'retirement itself never submits a test');
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, false);
    const retired = JSON.parse(dom.window.sessionStorage.getItem(storageKey));
    assert.equal(retired.operationId, original.operationId);
    assert.equal(retired.retired, true);
    assert.equal(retired.id, null, 'retirement retains the request ID without its unverified row hint');
    assert.match(root.querySelector('[data-email-test="history"]').textContent, new RegExp(original.operationId));
    controller.dispose();
    controller = createEmailTestController(options); controller.sync(); await settle();
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, false);
    root.querySelector('[data-email-test="send"]').click(); await settle();
    assert.equal(posts.length, 2, 'only a separate intentional send creates another POST');
    const next = JSON.parse(dom.window.sessionStorage.getItem(storageKey));
    assert.notEqual(next.operationId, original.operationId);
    assert.ok(posts[1].includes(next.operationId));
    assert.equal(next.pending, true);
    assert.match(root.querySelector('[data-email-test="history"]').textContent, new RegExp(original.operationId));
    controller.dispose();
  });
  for (const row of [
    { status: 'pending' }, { status: 'sending' }, { status: 'sent', sentUtc },
    { status: 'suppressed', suppressionReason: 'test_configuration_changed' },
    { status: 'failed', lastErrorCode: 'recipient_invalid' },
    ...['provider_timeout', 'transport_failure', 'ambiguous_expired_lease', 'provider_start_deadline_exceeded', null]
      .map(lastErrorCode => ({ status: 'failed', lastErrorCode }))
  ]) {
    await recoveryFixture(async ({ load, get, dom, advance }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: 'delayed-record', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
      const root = get('#operations-email-test');
      let visible = false, posts = 0;
      const controller = createEmailTestController({ root, context: () => value, observationLimit: 0,
        request: async (path, init = {}) => {
          if (path.includes('/test-context')) return saved(2);
          if (init.method === 'POST') {
            posts += 1;
            if (row.status === 'pending') return accepted;
            throw new Error('Lost submission');
          }
          if (!visible) throw notFound();
          return { code: 'ok', data: { id: accepted.data.id, organizationId: 2, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=', ...row } };
        } });
      controller.sync(); await settle(); await controller.send(); await controller.refresh();
      advance(60001); await controller.refresh();
      const retire = root.querySelector('[data-email-test="retire"]');
      assert.equal(retire.hidden, false);
      visible = true; retire.click(); await settle();
      const stored = JSON.parse(dom.window.sessionStorage.getItem('asap.staff.email-test.delayed-record.2'));
      assert.equal(stored.id, accepted.data.id, 'the final lookup recovers a delayed committed record');
      assert.equal(stored.retired, false, 'an existing outbox row is never retired by the client');
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, stored.pending);
      assert.equal(stored.pending, ['pending', 'sending'].includes(row.status) ||
        row.status === 'failed' && row.lastErrorCode !== 'recipient_invalid');
      assert.equal(retire.hidden, true);
      assert.equal(root.querySelector('[data-email-test="history"]').hidden, true);
      visible = false; await controller.refresh(); advance(60001); await controller.refresh();
      assert.equal(retire.hidden, true, '404 never permits retirement of an already-known durable record');
      assert.equal(posts, 1);
      controller.dispose();
    });
  }
  for (const failure of [
    () => new Error('Offline'),
    () => Object.assign(new Error('Unrelated 404'), { status: 404 }),
    () => Object.assign(new Error('Different 404'), { status: 404, response: { code: 'organization_not_found' } }),
    () => Object.assign(notFound(), { beforeDispatch: true }),
    ...[401, 403, 500].map(status => () => Object.assign(new Error('Unavailable'), { status })),
    () => null
  ]) {
    await recoveryFixture(async ({ load, get, advance }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: 'no-proof', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
      const root = get('#operations-email-test');
      let fail = false, posts = 0;
      const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') { posts += 1; throw new Error('Lost submission'); }
        if (fail) { const error = failure(); if (error) throw error; return { code: 'ok', data: { id: 1 } }; }
        throw notFound();
      } });
      controller.sync(); await settle(); await controller.send(); await controller.refresh();
      advance(60001); fail = true; await controller.refresh();
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true, 'failed reconciliation resets absence evidence');
      fail = false; await controller.refresh();
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true, 'absence must be re-established after a failure');
      advance(60001); await controller.refresh();
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, false);
      fail = true; root.querySelector('[data-email-test="retire"]').click(); await settle();
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true, 'failed final reconciliation never unblocks a send');
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true);
      assert.equal(posts, 1);
      controller.dispose();
    });
  }
  for (const change of ['scope', 'actor', 'session']) {
    await recoveryFixture(async ({ load, get, dom, advance }) => {
      const { createEmailTestController } = await load('email-test');
      let value = { ownerKey: 'recovery-owner', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
      const root = get('#operations-email-test'), finalRead = deferred(), posts = [];
      let pause = false;
      const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(value.organizationId);
        if (init.method === 'POST') { posts.push(path); throw new Error('Never submitted'); }
        if (pause) return finalRead.promise;
        throw notFound();
      } });
      controller.sync(); await settle(); await controller.send(); await controller.refresh();
      advance(60001); await controller.refresh();
      pause = true; root.querySelector('[data-email-test="retire"]').click(); await settle();
      const original = JSON.parse(dom.window.sessionStorage.getItem('asap.staff.email-test.recovery-owner.2'));
      value = { ...value, ...(change === 'scope' ? { organizationId: 3 }
        : change === 'actor' ? { ownerKey: 'replacement-owner' } : { active: false }) };
      controller.sync(); await settle();
      pause = false;
      if (change !== 'session') { root.querySelector('[data-email-test="send"]').click(); await settle(); }
      finalRead.reject(notFound()); await settle();
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem('asap.staff.email-test.recovery-owner.2')).pending, true);
      assert.equal(dom.window.sessionStorage.getItem('asap.staff.email-test.recovery-owner.2.retirement-references'), null);
      assert.doesNotMatch(root.textContent, /Retired the unrecorded/);
      if (change !== 'session') {
        const next = JSON.parse(dom.window.sessionStorage.getItem(`asap.staff.email-test.${value.ownerKey}.${value.organizationId}`));
        assert.equal(next.pending, true);
        assert.notEqual(next.operationId, original.operationId);
      }
      value = { ...value, ownerKey: 'recovery-owner', organizationId: 2, active: true };
      controller.sync(); await settle();
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true, 'a changed owner requires fresh reconciliation');
      assert.equal(posts.length, change === 'session' ? 1 : 2);
      controller.dispose();
    });
  }
  await recoveryFixture(async ({ load, get, dom, advance }) => {
    const { createEmailTestController } = await load('email-test');
    const value = { ownerKey: 'stale-status', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const root = get('#operations-email-test'), oldRead = deferred();
    let posts = 0, reads = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
      if (path.includes('/test-context')) return saved(2);
      if (init.method === 'POST') { posts += 1; throw new Error('Unrecorded'); }
      reads += 1; if (reads === 2) return oldRead.promise;
      throw notFound();
    } });
    controller.sync(); await settle(); await controller.send(); await controller.refresh();
    const stale = controller.refresh();
    advance(60001); await controller.refresh();
    root.querySelector('[data-email-test="retire"]').click(); await settle();
    root.querySelector('[data-email-test="send"]').click(); await settle();
    const storageKey = 'asap.staff.email-test.stale-status.2';
    const next = dom.window.sessionStorage.getItem(storageKey);
    oldRead.resolve({ code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } });
    await stale;
    assert.equal(dom.window.sessionStorage.getItem(storageKey), next, 'an old status cannot alter the new intent');
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    assert.doesNotMatch(root.querySelector('[data-email-test="result"]').textContent, /email service accepted/);
    assert.equal(posts, 2);
    controller.dispose();
  });
  await recoveryFixture(async ({ load, get, dom, advance }) => {
    const { createEmailTestController } = await load('email-test');
    let value = { ownerKey: 'late-ack', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const root = get('#operations-email-test'), oldPost = deferred();
    let posts = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
      if (path.includes('/test-context')) return saved(value.organizationId);
      if (init.method === 'POST') { posts += 1; if (posts === 1) return oldPost.promise; throw new Error('Unrecorded new submission'); }
      throw notFound();
    } });
    controller.sync(); await settle();
    const submitting = controller.send();
    value = { ...value, organizationId: 3 }; controller.sync(); await settle();
    value = { ...value, organizationId: 2 }; controller.sync(); await settle();
    advance(60001); await controller.refresh();
    let confirmations = 0;
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, () => { confirmations += 1; return false; });
    root.querySelector('[data-email-test="retire"]').click(); await settle();
    assert.equal(confirmations, 1);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true, 'canceling the warning preserves the pending intent');
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, () => true);
    root.querySelector('[data-email-test="retire"]').click(); await settle();
    root.querySelector('[data-email-test="send"]').click(); await settle();
    const storageKey = 'asap.staff.email-test.late-ack.2', next = dom.window.sessionStorage.getItem(storageKey);
    oldPost.resolve(accepted); await submitting;
    assert.equal(dom.window.sessionStorage.getItem(storageKey), next, 'an old POST acknowledgement cannot overwrite a newer intent');
    assert.equal(posts, 2);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    controller.dispose();
  });
  await recoveryFixture(async ({ load, get, dom, advance }) => {
    const { createEmailTestController } = await load('email-test');
    const value = { ownerKey: 'retain-failure', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
    const root = get('#operations-email-test');
    let posts = 0;
    const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
      if (path.includes('/test-context')) return saved(2);
      if (init.method === 'POST') { posts += 1; throw new Error('Never recorded'); }
      throw notFound();
    } });
    controller.sync(); await settle(); await controller.send();
    for (let index = 0; index < 3; index += 1) await controller.refresh();
    assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true, 'multiple immediate 404s do not establish sufficient absence');
    advance(60001); await controller.refresh();
    const setItem = dom.window.Storage.prototype.setItem;
    dom.window.Storage.prototype.setItem = function (key, data) {
      if (key.endsWith('.retirement-references')) throw new Error('Storage unavailable');
      return setItem.call(this, key, data);
    };
    root.querySelector('[data-email-test="retire"]').click(); await settle();
    assert.match(root.querySelector('[data-email-test="result"]').textContent, /Could not retain/);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem('asap.staff.email-test.retain-failure.2')).pending, true);
    assert.equal(posts, 1);
    controller.dispose();
  });
  for (const duringFinalRead of [false, true]) {
    await recoveryFixture(async ({ load, get, dom, advance }) => {
      const { createEmailTestController } = await load('email-test');
      let firstActive = true, pause = false, acknowledged = false, posts = 0;
      const value = { ownerKey: 'two-panels', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
      const oldPost = deferred(), finalRead = deferred(), firstRoot = get('#settings-email-test'), secondRoot = get('#operations-email-test');
      const request = async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') { posts += 1; return oldPost.promise; }
        if (pause) return finalRead.promise;
        if (acknowledged) return { code: 'ok', data: { id: accepted.data.id, organizationId: 2,
          status: 'failed', lastErrorCode: 'provider_timeout', deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } };
        throw notFound();
      };
      const first = createEmailTestController({ root: firstRoot, context: () => ({ ...value, active: firstActive }), request });
      const second = createEmailTestController({ root: secondRoot, context: () => value, request });
      first.sync(); await settle(); const submitting = first.send();
      firstActive = false; first.sync();
      second.sync(); await settle(); advance(60001); await second.refresh();
      pause = duringFinalRead; secondRoot.querySelector('[data-email-test="retire"]').click(); await settle();
      const storageKey = 'asap.staff.email-test.two-panels.2';
      if (!duringFinalRead) assert.equal(JSON.parse(dom.window.sessionStorage.getItem(storageKey)).retired, true);
      acknowledged = true; oldPost.resolve(accepted); await submitting;
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(storageKey)).id, accepted.data.id);
      if (duringFinalRead) { pause = false; finalRead.reject(notFound()); await settle(); }
      secondRoot.querySelector('[data-email-test="send"]').click(); await settle();
      assert.equal(posts, 1, 'a second panel must adopt a late known pending acknowledgement before authorizing Send');
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(storageKey)).pending, true);
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(storageKey)).id, accepted.data.id,
        'a final stale 404 cannot overwrite a durable reference learned by the other panel');
      await second.refresh();
      assert.match(secondRoot.querySelector('[data-email-test="result"]').textContent, /Acceptance is unconfirmed/);
      assert.equal(secondRoot.querySelector('[data-email-test="send"]').disabled, true);
      assert.equal(secondRoot.querySelector('[data-email-test="retire"]').hidden, true);
      first.dispose(); second.dispose();
    });
  }
  for (const missing of [null, '{invalid']) {
    await recoveryFixture(async ({ load, get, dom, advance }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: 'lost-storage', organizationId: 2, active: true, ready: true, dirty: false, blocked: false };
      const root = get('#operations-email-test');
      let posts = 0;
      const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') { posts += 1; throw new Error('Lost submission'); }
        throw notFound();
      } });
      controller.sync(); await settle(); await controller.send(); await controller.refresh();
      advance(60001); await controller.refresh();
      const key = 'asap.staff.email-test.lost-storage.2', original = dom.window.sessionStorage.getItem(key);
      if (missing === null) dom.window.sessionStorage.removeItem(key);
      else dom.window.sessionStorage.setItem(key, missing);
      controller.sync(); await settle(); await controller.send();
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true);
      assert.match(root.querySelector('[data-email-test="result"]').textContent, /stored test reference is unavailable/);
      assert.equal(posts, 1, 'lost or malformed storage cannot resolve an in-memory uncertain intent');
      dom.window.sessionStorage.setItem(key, original); await controller.refresh();
      assert.equal(root.querySelector('[data-email-test="retire"]').hidden, true, 'restoring storage requires fresh absence evidence');
      controller.dispose();
    });
  }
  for (const storageUnavailable of [false, true]) {
    await fixture(async ({ load, get, dom }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: 'navigation-recovery', organizationId: 2, active: true, ready: true };
      const root = get('#settings-email-test'), key = 'asap.staff.email-test.navigation-recovery.2';
      const navigations = [];
      const controller = createEmailTestController({ root, context: () => value,
        onOperations: (...args) => navigations.push(args), request: async (path, init = {}) => {
          if (path.includes('/test-context')) return saved(2);
          if (init.method === 'POST') throw new Error('Unknown acknowledgement');
          throw notFound();
        } });
      controller.sync(); await settle();
      assert.equal(root.querySelector('[data-email-test="operations"]').hidden, false);
      await controller.send();
      const original = JSON.parse(dom.window.sessionStorage.getItem(key));
      dom.window.sessionStorage.removeItem(key);
      if (storageUnavailable) dom.window.Storage.prototype.setItem = () => { throw new Error('Storage unavailable'); };
      root.querySelector('[data-email-test="operations"]').click(); await settle();
      assert.equal(navigations.length, storageUnavailable ? 0 : 1);
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      if (storageUnavailable) {
        assert.match(root.querySelector('[data-email-test="result"]').textContent, /Keep this page open and restore session storage/);
      } else {
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, original.operationId,
          'navigation preserves the original in-memory identity after storage loss');
        assert.equal(navigations[0][0], 2);
        assert.equal(navigations[0][1].ownerKey, value.ownerKey);
      }
      controller.dispose();
    });
  }
  for (const panel of ['settings', 'operations']) {
    for (const reason of ['recipient_domain_not_allowed', 'mail_not_configured']) {
      for (const order of ['context-first', 'status-first']) {
        await fixture(async ({ load, get, dom }) => {
          const { createEmailTestController } = await load('email-test');
          const root = get(`#${panel}-email-test`), contextRead = deferred(), statusRead = deferred();
          const value = { ownerKey: 'blocked-history', organizationId: 2, active: true, ready: true };
          const key = 'asap.staff.email-test.blocked-history.2';
          const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
          dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: accepted.data.id, status: 'sent', pending: false }));
          let initial = true, posts = 0, status = 'sent';
          const response = () => ({ code: 'ok', data: { id: accepted.data.id, organizationId: 2, status,
            sentUtc: status === 'sent' ? sentUtc : null,
            lastErrorCode: status === 'failed' ? 'provider_timeout' : null, deliveryMode: 'postmark', version: status === 'failed' ? 'AAAAAAAAAAI=' : 'AAAAAAAAAAE=' } });
          const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
            if (init.method === 'POST') posts += 1;
            if (path.includes('/test-context')) return contextRead.promise;
            if (initial) { initial = false; return statusRead.promise; }
            return response();
          } });
          controller.sync();
          const blocked = { ...saved(2), data: { ...saved(2).data, state: 'blocked', blockingReason: reason } };
          if (order === 'context-first') { contextRead.resolve(blocked); await settle(); statusRead.resolve(response()); }
          else { statusRead.resolve(response()); await settle(); contextRead.resolve(blocked); }
          await settle();
          const result = root.querySelector('[data-email-test="result"]');
          const guidance = reason === 'mail_not_configured' ? /Configure the System Postmark credential/ : /allowed-recipient policy/;
          assert.equal(result.hidden, false, `${panel}/${order}: completed history must not hide saved readiness guidance`);
          assert.match(result.textContent, guidance);
          assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
          if (panel === 'settings') {
             const delivery = root.querySelector('[data-email-test="delivery"]');
             assert.equal(delivery.textContent, 'Saved delivery mode: Postmark');
             assert.equal(delivery.classList.contains('settings-email-test-live'), false);
          } else {
             assert.equal(root.querySelector('[data-email-test="context"] dd:last-child').textContent, 'Postmark');
          }
          status = 'failed'; await controller.refresh();
          assert.match(result.textContent, /Acceptance is unconfirmed/);
          assert.match(result.textContent, guidance, 'readiness and unresolved outcome guidance remain independently visible');
          const stored = JSON.parse(dom.window.sessionStorage.getItem(key));
          assert.equal(stored.operationId, operationId);
          assert.equal(stored.id, accepted.data.id);
          assert.equal(stored.pending, true);
          await controller.send(); assert.equal(posts, 0, 'blocked configuration never weakens the original intent guard');
          controller.dispose();
        });
      }
    }
    for (const outcome of [
      { status: 'pending', pending: true, message: /queued for processing/ },
      { status: 'sent', sentUtc, pending: false, message: /^$/ },
      { status: 'suppressed', suppressionReason: 'test_configuration_changed', pending: false, message: /not sent/ },
      { status: 'failed', lastErrorCode: 'recipient_invalid', pending: false, message: /could not complete/ },
      { status: 'failed', lastErrorCode: 'provider_timeout', pending: true, message: /Acceptance is unconfirmed/ }
    ]) {
      await fixture(async ({ load, get, dom }) => {
        const { createEmailTestController } = await load('email-test');
        const clock = controlledTimers(dom.window);
        const root = get(`#${panel}-email-test`), submissions = [];
        const value = { ownerKey: `outcome-${panel}`, organizationId: 2, active: true, ready: true };
        let posts = 0;
        const controller = createEmailTestController({ root, context: () => value,
          observationLimit: 0, onSubmitted: owner => submissions.push(owner),
          request: async (path, init = {}) => {
            if (path.includes('/test-context')) return saved(2);
            if (init.method === 'POST') { posts += 1; return accepted; }
            return { code: 'ok', data: { id: accepted.data.id, organizationId: 2, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=', ...outcome } };
          } });
        controller.sync(); await settle(); await controller.send();
        await settle(); clock.advance(6000);
        assert.match(root.querySelector('[data-email-test="result"]').textContent, outcome.message);
        assert.equal(root.querySelector('[data-email-test="result"]').hidden, outcome.status === 'sent');
        assert.equal(root.querySelector('[data-email-test="send"]').disabled, outcome.pending);
        assert.equal(submissions.length, 1, 'every accepted submission requests a log refresh');
        assert.equal(submissions[0].ownerKey, value.ownerKey);
        await controller.refresh();
        assert.equal(posts, 1, 'status refresh never sends a second test');
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(`asap.staff.email-test.${value.ownerKey}.2`)).pending, outcome.pending);
        controller.dispose();
      });
    }
  }
  for (const change of ['replacement', 'stored-status', 'new-send', 'scope', 'account', 'deactivate', 'cancel']) {
    await fixture(async ({ load, get, dom }) => {
      const { createEmailTestController } = await load('email-test');
      controlledTimers(dom.window);
      let value = { ownerKey: 'observation-owner', organizationId: 2, active: true, ready: true };
      const key = 'asap.staff.email-test.observation-owner.2';
      const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      const root = get('#operations-email-test');
      let id = accepted.data.id, posts = 0;
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, pending: false, status: 'sent' }));
      const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(value.organizationId);
        if (init.method === 'POST') { posts += 1; id = '9007199254740995'; return { ...accepted, data: { ...accepted.data, id } }; }
        return { code: 'ok', data: { id, organizationId: value.organizationId, status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } };
      } });
      controller.sync(); await settle();
      const cancellation = new dom.window.AbortController();
      const current = await controller.refresh({ signal: cancellation.signal });
      assert.equal(current().id, accepted.data.id);
      if (change === 'replacement') {
        dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId: '2d52da70-c805-4e99-ac52-b2f30cab4120', id: '9007199254740995', pending: true }));
      } else if (change === 'stored-status') {
        dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id, pending: true, status: 'failed',
          lastErrorCode: 'provider_timeout', version: 'AAAAAAAAAAI=' }));
      } else if (change === 'new-send') {
        await controller.send(); await settle();
        assert.notEqual(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
      } else if (change === 'scope') {
        value = { ...value, organizationId: 3 }; controller.sync(); await settle();
      } else if (change === 'account') {
        value = { ...value, ownerKey: 'replacement-owner' }; controller.sync(); await settle();
      } else if (change === 'deactivate') {
        value = { ...value, active: false }; controller.sync();
      } else cancellation.abort();
      assert.equal(current(), null, `${change}: an old accessor cannot return a stale or replacement operation`);
      assert.equal(posts, change === 'new-send' ? 1 : 0);
      controller.dispose();
    });
  }
  for (const panel of ['settings', 'operations']) {
    for (const version of [undefined, 'unreadable', 'AAE=', 'AAAAAAAAAAJ=']) {
      await fixture(async ({ load, get, dom }) => {
        const { createEmailTestController } = await load('email-test');
        const value = { ownerKey: 'invalid-version', organizationId: 2, active: true, ready: true };
        const key = 'asap.staff.email-test.invalid-version.2';
        const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
        const original = JSON.stringify({ operationId, id: accepted.data.id, pending: true, status: 'pending' });
        dom.window.sessionStorage.setItem(key, original);
        const root = get(`#${panel}-email-test`);
        let currentVersion = version, posts = 0;
        const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
          if (path.includes('/test-context')) return saved(2);
          if (init.method === 'POST') posts += 1;
          return { code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc, deliveryMode: 'postmark', version: currentVersion } };
        } });
        controller.sync(); await settle();
        const guarded = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(guarded.operationId, operationId);
        assert.equal(guarded.id, accepted.data.id);
        assert.equal(guarded.status, 'pending', 'unreadable freshness cannot advance saved processing state');
        assert.equal(guarded.pending, true);
        assert.equal(guarded.version, undefined);
        assert.equal(guarded.unconfirmed, true, 'unreadable status retains a Send guard across restoration');
        assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
        assert.match(root.querySelector('[data-email-test="result"]').textContent, /outcome is unconfirmed/);
        await assert.rejects(controller.recover(2, operationId, () => true), /could not be confirmed/,
          'legacy exact recovery also requires readable freshness evidence');
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).unconfirmed, true);
        assert.equal(await controller.refresh(), undefined, 'malformed observations cannot supply a presentation accessor');
        await controller.send(); assert.equal(posts, 0);
        currentVersion = 'AAAAAAAAAAI='; await controller.refresh();
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, false);
        controller.dispose();
      });
    }
  }
  for (const panel of ['settings', 'operations']) {
    await fixture(async ({ load, get, dom }) => {
      const { createEmailTestController } = await load('email-test');
      let value = { ownerKey: 'reconciling-owner', organizationId: 2, active: true, ready: true, reconciling: true };
      const root = get(`#${panel}-email-test`), key = 'asap.staff.email-test.reconciling-owner.2';
      const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: accepted.data.id, pending: false, status: 'failed' }));
      let reads = 0, posts = 0;
      const controller = createEmailTestController({ root, context: () => value, request: async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') posts += 1;
        reads += 1;
        return { code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'failed',
          lastErrorCode: 'mail_not_configured', version: 'AAAAAAAAAAE=' } };
      } });
      controller.sync(); await settle();
      assert.ok(reads > 0, 'the submission guard does not cancel status reconciliation');
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      assert.match(root.querySelector('[data-email-test="result"]').textContent, /Checking the current test and email log/);
      await controller.send(); root.querySelector('[data-email-test="send"]').dispatchEvent(new dom.window.Event('click'));
      assert.equal(posts, 0);
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
      value = { ...value, reconciling: false }; controller.sync();
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, false, 'consumed reconciliation releases a resolved request');
      controller.dispose();
    });
  }
  for (const panel of ['settings', 'operations']) {
    for (const outcome of ['failed', 'malformed', 'older']) {
      await fixture(async ({ load, get, dom }) => {
        const { createEmailTestController } = await load('email-test');
        const value = { ownerKey: 'restored-terminal', organizationId: 2, active: true, ready: true };
        const key = 'asap.staff.email-test.restored-terminal.2';
        const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
        dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: accepted.data.id, status: 'failed',
          lastErrorCode: 'mail_not_configured', pending: false, version: 'AAAAAAAAAAI=' }));
        const root = get(`#${panel}-email-test`), send = root.querySelector('[data-email-test="send"]');
        const result = root.querySelector('[data-email-test="result"]');
        let read = deferred(), posts = 0;
        const options = { root, context: () => value, request: async (path, init = {}) => {
          if (path.includes('/test-context')) return saved(2);
          if (init.method === 'POST') posts += 1;
          return read.promise;
        } };
        let controller = createEmailTestController(options);
        controller.sync(); await settle();
        assert.equal(send.disabled, true, `${panel}: restoration blocks Send while its exact read is held`);
        assert.match(result.textContent, /Checking the current test/);
        await controller.send(); send.dispatchEvent(new dom.window.Event('click'));
        assert.equal(posts, 0);
        if (outcome === 'failed') read.reject(Object.assign(new Error('Unavailable'), { status: 503 }));
        else read.resolve({ code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc,
          deliveryMode: 'postmark', version: outcome === 'older' ? 'AAAAAAAAAAE=' : 'unreadable' } });
        await settle();
        let stored = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(stored.operationId, operationId);
        assert.equal(stored.status, 'failed');
        assert.equal(stored.version, 'AAAAAAAAAAI=');
        assert.equal(stored.pending, false, 'a lookup failure does not invent a processing result');
        assert.equal(stored.unconfirmed, true);
        assert.equal(send.disabled, true, `${outcome}: unreadable status must not release Send`);
        assert.match(result.textContent, /outcome is unconfirmed.*Another test remains blocked.*Reference/);
        await controller.send(); assert.equal(posts, 0);
        controller.dispose();
        read = deferred();
        controller = createEmailTestController(options); controller.sync(); await settle();
        assert.equal(send.disabled, true, 'the persisted unresolved guard survives controller recreation');
        read.reject(Object.assign(new Error('Still unavailable'), { status: 503 })); await settle();
        await controller.send(); send.dispatchEvent(new dom.window.Event('click'));
        assert.equal(posts, 0);
        assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).operationId, operationId);
        read = deferred();
        const recovering = controller.refresh();
        read.resolve({ code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc,
          deliveryMode: 'postmark', version: 'AAAAAAAAAAM=' } });
        await recovering;
        stored = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(stored.unconfirmed, false, 'a fresh valid exact completion releases the unresolved guard');
        assert.equal(stored.operationId, operationId);
        assert.equal(send.disabled, false);
        assert.equal(result.hidden, true, 'confirmed routine success still belongs in the log');
        assert.equal(posts, 0);
        controller.dispose();
      });
    }
  }
  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const value = { ownerKey: 'cancelled-review', organizationId: 2, active: true, ready: true };
    const key = 'asap.staff.email-test.cancelled-review.2';
    dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId: '130e5f99-b59c-4e39-9718-bec1e7e5d94d',
      id: accepted.data.id, pending: false, status: 'sent', version: 'AAAAAAAAAAE=' }));
    let held = null;
    const controller = createEmailTestController({ root: get('#settings-email-test'), context: () => value,
      request: async path => path.includes('/test-context') ? saved(2) : held ? held.promise
        : { code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' } } });
    controller.sync(); await settle();
    const before = dom.window.sessionStorage.getItem(key), cancellation = new dom.window.AbortController();
    held = deferred();
    const refresh = controller.refresh({ signal: cancellation.signal });
    cancellation.abort(); held.reject(Object.assign(new Error('Cancelled read'), { name: 'AbortError' }));
    await refresh;
    assert.equal(dom.window.sessionStorage.getItem(key), before, 'cancellation cannot persist an ordinary unconfirmed failure');
    assert.equal(get('#settings-email-test [data-email-test="send"]').disabled, false);
    controller.dispose();
  });
  for (const panel of ['settings', 'operations']) {
    await fixture(async ({ load, get, dom }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: 'lost-terminal-storage', organizationId: 2, active: true, ready: true };
      const key = 'asap.staff.email-test.lost-terminal-storage.2';
      const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: accepted.data.id, pending: false,
        status: 'failed', lastErrorCode: 'mail_not_configured', version: 'AAAAAAAAAAE=' }));
      const root = get(`#${panel}-email-test`), navigations = [];
      let posts = 0;
      const controller = createEmailTestController({ root, context: () => value,
        onOperations: scope => navigations.push(scope), request: async (path, init = {}) => {
          if (path.includes('/test-context')) return saved(2);
          if (init.method === 'POST') posts += 1;
          throw Object.assign(new Error('Status unavailable'), { status: 503 });
        } });
      controller.sync(); await settle();
      assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).unconfirmed, true,
        'a real failed exact lookup creates the unresolved guard');
      dom.window.sessionStorage.removeItem(key);
      controller.sync(); await controller.send();
      root.querySelector('[data-email-test="send"]').dispatchEvent(new dom.window.Event('click'));
      assert.equal(posts, 0, 'removing persisted status cannot resolve the in-memory guarded request');
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      assert.match(root.querySelector('[data-email-test="result"]').textContent, /stored test reference is unavailable/);
      if (panel === 'settings') {
        root.querySelector('[data-email-test="operations"]').click(); await settle();
        const restored = JSON.parse(dom.window.sessionStorage.getItem(key));
        assert.equal(restored.operationId, operationId); assert.equal(restored.id, accepted.data.id);
        assert.equal(restored.pending, false); assert.equal(restored.unconfirmed, true);
        assert.deepEqual(navigations, [2], 'Settings retains the guarded terminal request before departure');
      }
      controller.dispose();
    });
  }
  for (const outcome of ['failed', 'valid', 'cancelled']) {
    await fixture(async ({ load, get, dom }) => {
      const { createEmailTestController } = await load('email-test');
      const value = { ownerKey: 'storage-before-observation', organizationId: 2, active: true, ready: true };
      const key = 'asap.staff.email-test.storage-before-observation.2';
      const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
      dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: accepted.data.id, pending: false,
        status: 'failed', lastErrorCode: 'mail_not_configured', version: 'AAAAAAAAAAE=' }));
      let held = deferred(), posts = 0;
      const request = async (path, init = {}) => {
        if (path.includes('/test-context')) return saved(2);
        if (init.method === 'POST') posts += 1;
        return held.promise;
      };
      const root = get('#settings-email-test'), navigations = [];
      let controller = createEmailTestController({ root, context: () => value, request,
        onOperations: scope => navigations.push(scope) });
      controller.sync(); await settle();
      const cancellation = new dom.window.AbortController();
      const observation = outcome === 'cancelled' ? controller.refresh({ signal: cancellation.signal }) : null;
      await settle();
      dom.window.sessionStorage.removeItem(key);
      if (outcome === 'failed') held.reject(Object.assign(new Error('Status unavailable'), { status: 503 }));
      else if (outcome === 'valid') held.resolve({ code: 'ok', data: { id: accepted.data.id, organizationId: 2,
        status: 'sent', sentUtc, deliveryMode: 'postmark', version: 'AAAAAAAAAAI=' } });
      else {
        cancellation.abort(); held.reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
        await observation;
        assert.doesNotMatch(root.querySelector('[data-email-test="result"]').textContent, /outcome is unconfirmed/,
          'cancellation alone does not become an ordinary status failure');
      }
      await settle();
      if (outcome !== 'cancelled') {
        assert.equal(root.querySelector('[data-email-test="send"]').disabled, true,
          'missing storage guards the original before a failed or valid observation can return early');
      }
      await controller.send(); root.querySelector('[data-email-test="send"]').dispatchEvent(new dom.window.Event('click'));
      assert.equal(posts, 0);
      assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
      assert.match(root.querySelector('[data-email-test="result"]').textContent, /stored test reference is unavailable/);
      root.querySelector('[data-email-test="operations"]').click(); await settle();
      let stored = JSON.parse(dom.window.sessionStorage.getItem(key));
      assert.deepEqual(navigations, [2]);
      assert.equal(stored.operationId, operationId); assert.equal(stored.id, accepted.data.id);
      assert.equal(stored.unconfirmed, true); assert.equal(stored.pending, false);
      assert.equal(stored.status, 'failed'); assert.equal(stored.version, 'AAAAAAAAAAE=');
      controller.dispose();
      held = deferred();
      controller = createEmailTestController({ root: get('#operations-email-test'), context: () => value, request });
      controller.sync(); await settle();
      assert.equal(get('#operations-email-test [data-email-test="send"]').disabled, true, 'the original guard survives restoration');
      held.resolve({ code: 'ok', data: { id: accepted.data.id, organizationId: 2, status: 'sent', sentUtc,
        deliveryMode: 'postmark', version: 'AAAAAAAAAAI=' } });
      await settle();
      stored = JSON.parse(dom.window.sessionStorage.getItem(key));
      assert.equal(stored.operationId, operationId); assert.equal(stored.unconfirmed, false);
      assert.equal(stored.status, 'sent'); assert.equal(stored.version, 'AAAAAAAAAAI=');
      assert.equal(get('#operations-email-test [data-email-test="send"]').disabled, false,
        'restored storage and a fresh valid completion recover ordinary new-send permission');
      assert.equal(posts, 0);
      controller.dispose();
    });
  }
  await fixture(async ({ load, get, dom }) => {
    const { createEmailTestController } = await load('email-test');
    const value = { ownerKey: 'adoption-review', organizationId: 2, active: true, ready: true };
    const key = 'asap.staff.email-test.adoption-review.2';
    const operationId = '130e5f99-b59c-4e39-9718-bec1e7e5d94d';
    const root = get('#operations-email-test');
    dom.window.sessionStorage.setItem(key, JSON.stringify({ operationId, id: accepted.data.id, status: 'failed',
      lastErrorCode: 'mail_not_configured', pending: false, unconfirmed: true, version: 'AAAAAAAAAAI=' }));
    let exact;
    const controller = createEmailTestController({ root, context: () => value, request: async path => {
      if (path.includes('/test-context')) return saved(2);
      if (exact) return { code: 'ok', data: exact };
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    } });
    controller.sync(); await settle();
    const row = { id: accepted.data.id, organizationId: 2, operationId, status: 'failed', lastErrorCode: 'mail_not_configured',
      deliveryClass: 'operational_test', deliveryMode: 'postmark', version: 'AAAAAAAAAAE=' };
    const before = dom.window.sessionStorage.getItem(key);
    exact = row;
    assert.equal(await controller.recover(2, operationId, () => true), null, 'older adoption cannot clear a newer remembered guard');
    exact = { ...row, id: '9007199254740995', version: 'AAAAAAAAAAM=' };
    await assert.rejects(controller.recover(2, operationId, () => true), /could not be confirmed/,
      'a mismatching paired response cannot replace the acknowledged reference');
    const otherIntent = '2d52da70-c805-4e99-ac52-b2f30cab4120';
    assert.equal(await controller.recover(2, otherIntent, () => true), null,
      'another operation cannot replace an unresolved remembered request');
    exact = { ...row, operationId: undefined, version: 'AAAAAAAAAAM=' };
    await assert.rejects(controller.recover(2, operationId, () => true), /could not be confirmed/,
      'a legacy outcome without the original request ID cannot settle the journal');
    assert.equal(dom.window.sessionStorage.getItem(key), before);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    exact = { ...row, version: 'AAAAAAAAAAI=' };
    assert.deepEqual(await controller.recover(2, operationId, () => true), exact,
      'equal valid evidence for the original reference can confirm its result');
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).unconfirmed, false);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, false);
    exact = { ...row, status: 'pending', version: 'AAAAAAAAAAM=' };
    assert.deepEqual(await controller.recover(2, operationId, () => true), exact);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem(key)).pending, true);
    assert.equal(root.querySelector('[data-email-test="send"]').disabled, true);
    controller.dispose();
  });
  console.log('Shared saved-configuration email test controller lifecycle, no-replay and mode evidence passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
