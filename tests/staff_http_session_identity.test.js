const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const frontend = path.join(__dirname, '..', 'src', 'Asap.Web', 'Frontend');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-session-identity-'));
  fs.cpSync(path.join(frontend, 'staff'), path.join(temporary, 'staff'), { recursive: true });
  fs.cpSync(path.join(frontend, 'shared'), path.join(temporary, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}\n');
  try {
    const requests = [];
    let identity = '1';
    let holdOldProbe = false;
    let releaseOldProbe;
    global.fetch = async (url, options = {}) => {
      requests.push({ url, method: options.method });
      if (url === '/api/asap/staff/session') {
        const probeIdentity = identity;
        const reply = { ok: true, status: 200, json: async () => ({ authenticated: true, accessAllowed: true,
          antiforgeryToken: `token-${probeIdentity}`, staff: {
            id: probeIdentity, tenantId: '11111111-1111-1111-1111-111111111111',
            authenticationEmail: `${probeIdentity}@example.org`, role: 'staff', organizationId: 2
          } }) };
        if (holdOldProbe) {
          holdOldProbe = false;
          return new Promise(resolve => { releaseOldProbe = () => resolve(reply); });
        }
        return reply;
      }
      if (url === '/api/asap/staff/test-mutation') {
        return { ok: true, status: 200, json: async () => ({ committed: true }) };
      }
      throw new Error(`Unexpected request ${url}`);
    };
    const http = await import(pathToFileURL(path.join(temporary, 'staff/js/http.js')).href);
    let invalidations = 0;
    http.onSessionInvalid(() => { invalidations += 1; });
    await http.loadStaffSession();
    const events = [];
    const circular = {};
    circular.self = circular;
    await assert.rejects(http.authorizedJson('/api/asap/staff/test-mutation', {
      method: 'POST', body: circular, beforeDispatch: () => events.push('dispatch'),
      onDispatchFailure: () => events.push('failure')
    }), error => error instanceof TypeError && error.beforeDispatch === true);
    assert.deepEqual(events, [], 'Serialization failure has no dispatch or response evidence');
    holdOldProbe = true;
    const oldProbe = assert.rejects(http.authorizedJson('/api/asap/staff/test-read'),
      error => error.status === 401 && error.response?.code === 'staff_session_changed');
    assert.equal(typeof releaseOldProbe, 'function');
    identity = '2';
    await assert.rejects(http.authorizedJson('/api/asap/staff/test-mutation', {
      method: 'POST', body: { version: 'old-account' }
    }), error => error.status === 401 && error.response?.code === 'staff_session_changed');
    releaseOldProbe();
    await oldProbe;
    await assert.rejects(http.authorizedJson('/api/asap/staff/test-mutation', {
      method: 'POST', body: { version: 'still-old-account' }
    }), error => error.status === 401 && error.response?.code === 'staff_session_changed');
    assert.equal(invalidations, 1);
    assert.equal(requests.filter(item => item.url === '/api/asap/staff/test-mutation').length, 0,
      'the old account must be invalidated before any mutation is sent');
    for (const [component, change] of [['email', { authenticationEmail: 'replacement@example.org' }],
      ['role', { role: 'admin' }], ['organization', { organizationId: 3 }]]) {
      const scopedHttp = await import(pathToFileURL(path.join(temporary, 'staff/js/http.js')).href + `?${component}`);
      const captured = { id: '20', tenantId: 'actor-tenant', authenticationEmail: 'original@example.org', role: 'staff', organizationId: 2 };
      let staff = captured, posted = 0, invalidated = 0;
      global.fetch = async (url, options = {}) => {
        if (url.endsWith('/session')) return { ok: true, status: 200, json: async () => ({ authenticated: true,
          accessAllowed: true, staff, antiforgeryToken: 'token' }) };
        assert.equal(options.method, 'POST'); posted++;
        return { ok: true, status: 200, json: async () => ({ committed: true }) };
      };
      scopedHttp.onSessionInvalid(() => { invalidated++; }); await scopedHttp.loadStaffSession();
      staff = { ...captured, displayName: 'Revised', version: 'v2', purchaseReminderDefault: true };
      await scopedHttp.authorizedJson('/api/asap/staff/test-mutation', { method: 'POST', body: { version: 'captured' } });
      assert.equal(posted, 1, 'ordinary preferences preserve the actor preflight');
      staff = { ...staff, ...change };
      await assert.rejects(scopedHttp.authorizedJson('/api/asap/staff/test-mutation', { method: 'POST' }),
        error => error.status === 401 && error.response?.code === 'staff_session_changed');
      assert.equal(posted, 1, `${component} replacement cannot submit an old actor command`);
      assert.equal(invalidated, 1);
    }
    const historyHttp = await import(pathToFileURL(path.join(temporary, 'staff/js/http.js')).href + '?history');
    let library = 2;
    global.fetch = async (url, options = {}) => {
      if (url.endsWith('/session')) return { ok: true, status: 200, json: async () => ({ authenticated: true,
        accessAllowed: true, antiforgeryToken: 'token', staff: { id: '20', tenantId: 'tenant',
          authenticationEmail: 'admin@example.org', role: 'admin', organizationId: library } }) };
      assert.equal(url, '/api/asap/staff/email-operations/search?scope=2');
      assert.equal(options.method, 'POST');
      library = 3;
      return { ok: true, status: 200, json: async () => ({ scope: '2', items: [], count: 0 }) };
    };
    await historyHttp.loadStaffSession();
    await assert.rejects(historyHttp.authorizedJson('/api/asap/staff/email-operations/search?scope=2', {
      method: 'POST', body: { search: 'reader@example.org' }
    }), error => error.status === 401 && error.response?.code === 'staff_session_changed',
    'A private search must revalidate the session after the read, just like history GET.');
    const previewHttp = await import(pathToFileURL(path.join(temporary, 'staff/js/http.js')).href + '?preview');
    let selectedLibrary = 2;
    const previewPath = '/api/asap/staff/settings/email-preview';
    const reads = [];
    global.fetch = async (url, options) => {
      reads.push(url);
      if (url.endsWith('/session')) return { ok: true, status: 200, json: async () => ({ authenticated: true,
        accessAllowed: true, staff: { id: '20', tenantId: 'tenant', role: 'admin', organizationId: selectedLibrary },
        antiforgeryToken: 'token' }) };
      assert.equal(options.method, 'POST');
      assert.equal(url, previewPath);
      selectedLibrary = 3;
      return { ok: true, status: 200, json: async () => ({ subject: 'Old library', bodyText: 'Draft', bodyHtml: 'Draft' }) };
    };
    await previewHttp.loadStaffSession();
    await assert.rejects(previewHttp.authorizedJson(previewPath, { method: 'POST',
      body: { orgId: '2', templateKey: 'rejected', subject: 'Old library', body: 'Draft', completeExample: true } }),
    error => error.status === 401 && error.response?.code === 'staff_session_changed');
    const session = '/api/asap/staff/session';
    assert.deepEqual(reads, [session, session, previewPath, session], 'Reject the result after a change in access during preview.');
    console.log('Staff HTTP preflight: replaced account and three same-ID identity boundaries reject dispatch; preferences preserve it');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
