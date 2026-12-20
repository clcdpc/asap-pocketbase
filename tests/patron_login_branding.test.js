const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { patronSession, patronUiText } = require('./helpers/patron-session-fixture');

const byId = id => document.getElementById(id);
const submission = { preventDefault() {} };

function branding(prefix, id) {
  return patronUiText(prefix, {
    loginPrompt: 'Enter {{barcode_label}} and {{pin_label}}.',
    logoUrl: '/api/asap/config/logo?libraryOrgId=' + id
  });
}

function assertBranding(prefix, id) {
  assert.equal(document.title, prefix + ' Material Suggestion');
  assert.equal(byId('main-title').textContent, document.title);
  assert.equal(byId('ui-login-prompt').textContent, `Enter ${prefix} Card and ${prefix} PIN.`);
  assert.equal(byId('ui-login-note-container').textContent, prefix + ' login note.');
  assert.equal(byId('lbl-barcode-login').textContent, prefix + ' Card');
  assert.equal(byId('lbl-pin-login').textContent, prefix + ' PIN');
  assert.equal(byId('nav-logo').classList.contains('hidden'), false);
  assert.equal(byId('nav-logo').alt, prefix + ' logo');
  assert.equal(byId('nav-logo').getAttribute('src'), '/api/asap/config/logo?libraryOrgId=' + id);
  assert.equal(byId('app-icon').href, byId('nav-logo').src);
}

async function openPortal(t, { explicit = false, restore = false, pending } = {}) {
  const frontend = path.join(__dirname, '..', 'src', 'Asap.Web', 'Frontend');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-patron-branding-'));
  const dom = new JSDOM(fs.readFileSync(path.join(frontend, 'patron', 'index.html'), 'utf8'), {
    url: 'https://localhost/patron/' + (explicit ? '?libraryOrgId=2' : '')
  });
  t.after(() => {
    dom.window.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  for (const folder of ['patron', 'shared']) {
    fs.cpSync(path.join(frontend, folder), path.join(temporary, folder), { recursive: true });
  }
  fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
  global.window = dom.window;
  for (const key of ['document', 'localStorage', 'sessionStorage', 'FormData', 'Option', 'Event']) {
    global[key] = window[key];
  }
  localStorage.setItem('asap_patron_library_org_id', '4');
  if (restore) sessionStorage.setItem('asap_patron_token', 'token-A');

  const requests = [];
  global.fetch = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    requests.push({ pathname, searchParams, ...options });
    if (pathname === '/api/asap/config') {
      if (pending) await pending.promise;
      return Response.json(explicit ? branding('A', 2) : branding('System', 1));
    }
    if (pathname.endsWith('/logout')) return new Response(null, { status: 204 });
    if (pathname.endsWith('/suggestions')) {
      return Response.json({ message: 'Your session has expired. Please log in again.' }, { status: 401 });
    }
    const restoring = pathname.endsWith('/session');
    if (!restoring && !pathname.endsWith('/login')) throw new Error('Unexpected request ' + pathname);
    const card = restoring ? 'A' : JSON.parse(options.body).username;
    const home = card === 'A' ? 2 : 3;
    const destination = explicit ? 2 : home;
    return Response.json(patronSession(card, restoring ? null : 'token-' + card, {
      experienceLibraryOrgId: explicit ? 2 : null,
      experienceLibraryOrgName: explicit ? 'A Library' : null,
      patronHomeLibraryOrgId: home,
      patronHomeLibraryOrgName: card + ' Library',
      effectiveLibraryOrgId: destination,
      crossLibraryLogin: home !== destination,
      ui_text: branding(explicit ? 'A' : card, destination)
    }));
  };
  const load = name => import(pathToFileURL(path.join(temporary, 'patron', 'js', name + '.js')));
  const bootstrap = await load('bootstrap');
  const auth = await load('auth');
  const submit = await load('submit');
  const initialization = bootstrap.initPatronApp();
  if (!pending) await initialization;
  assert.equal(requests[0].searchParams.get('libraryOrgId'), explicit ? '2' : null);

  async function login(card) {
    byId('barcode').value = card;
    byId('pin').value = '1234';
    await auth.handleLoginSubmit(submission);
    assert.deepEqual(JSON.parse(requests.at(-1).body), {
      username: card, password: '1234', ...(explicit ? { libraryOrgId: '2' } : {})
    });
    assert.equal(byId('step-form').classList.contains('hidden'), false);
    assert.equal(byId('display-barcode').textContent, card);
  }
  return { initialization, requests, login, logout: auth.logout, submit };
}

test('generic sign-out restores system branding before the next card selects its home library', async t => {
  const portal = await openPortal(t);
  assertBranding('System', 1);
  await portal.login('A');
  assertBranding('A', 2);
  await portal.logout();
  assert.equal(document.activeElement, byId('barcode'));
  assert.equal(byId('step-login').classList.contains('hidden'), false);
  assertBranding('System', 1);
  await portal.login('B');
  assertBranding('B', 3);
});

test('a restored generic session expiring on submit returns to the system login and explains why', async t => {
  const portal = await openPortal(t, { restore: true });
  assert.equal(portal.requests[1].searchParams.get('generic'), 'true');
  assert.equal(portal.requests[1].searchParams.has('libraryOrgId'), false);
  assertBranding('A', 2);
  await portal.submit.handleSuggestionSubmit(submission);
  assert.equal(byId('step-login').classList.contains('hidden'), false);
  assert.equal(sessionStorage.getItem('asap_patron_token'), null);
  assert.equal(document.activeElement, byId('login-error'));
  assert.match(byId('login-error').textContent, /session has expired/);
  assertBranding('System', 1);
  await portal.login('B');
  assertBranding('B', 3);
});

test('an explicit route retains its branding and destination across sign-out', async t => {
  const portal = await openPortal(t, { explicit: true });
  await portal.login('A');
  await portal.logout();
  assertBranding('A', 2);
  await portal.login('B');
  assertBranding('A', 2);
});

for (const releaseAt of ['login screen', 'second session']) {
  test('generic startup configuration arriving at the ' + releaseAt + ' respects the current session', async t => {
    const pending = Promise.withResolvers();
    const portal = await openPortal(t, { pending });
    await portal.login('A');
    await portal.logout();
    assert.equal(document.title, 'Material Suggestion');
    assert.equal(byId('ui-login-prompt').textContent, '');
    assert.equal(byId('ui-login-note-container').textContent, '');
    assert.equal(byId('nav-logo').classList.contains('hidden'), true);
    assert.equal(byId('nav-logo').hasAttribute('src'), false);
    assert.equal(byId('nav-logo').alt, 'Library Logo');
    assert.equal(byId('app-icon').getAttribute('href'), '/jpl.png');
    if (releaseAt === 'second session') {
      await portal.login('B');
      byId('title').value = 'B draft';
    }
    pending.resolve();
    await portal.initialization;
    if (releaseAt === 'second session') {
      assertBranding('B', 3);
      assert.equal(byId('title').value, 'B draft');
      assert.equal(sessionStorage.getItem('asap_patron_token'), 'token-B');
      await portal.logout();
    }
    assertBranding('System', 1);
  });
}
