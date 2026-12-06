const { titleQueuePage } = require('./helpers/staff-controller.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const frontend = path.join(root, 'src', 'Asap.Web', 'Frontend');
const response = (status, body) => ({
  ok: status < 400,
  status,
  statusText: status < 400 ? 'OK' : 'Request failed',
  json: async () => body
});
const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve));
};
async function until(predicate, message) {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(predicate(), message);
}

(async () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-staff-suggestion-ui-'));
  let dom;
  try {
    fs.cpSync(path.join(frontend, 'staff'), path.join(temporary, 'staff'), { recursive: true });
    fs.cpSync(path.join(frontend, 'shared'), path.join(temporary, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
    dom = new JSDOM(fs.readFileSync(path.join(frontend, 'staff', 'index.html'), 'utf8'), {
      url: 'https://localhost/staff/',
      pretendToBeVisual: true
    });
    global.window = dom.window;
    global.document = dom.window.document;
    global.FormData = dom.window.FormData;
    global.URLSearchParams = dom.window.URLSearchParams;
    global.Node = dom.window.Node;
    global.HTMLElement = dom.window.HTMLElement;
    global.DOMParser = dom.window.DOMParser;
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, () => true);
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    dom.window.gridjs = require(path.join(frontend, 'vendor/gridjs/6.2.0/gridjs.umd.js'));

    const requests = [];
    const staff = {
      id: '20',
      role: 'super_admin',
      organizationId: 1,
      organizationName: 'System',
      displayName: 'Library staff',
      userPrincipalName: 'staff@example.org',
      defaultMineUnclaimedFilter: false
    };
    const organizations = [{ id: 2, name: 'Test Library' }];
    const configuration = {
      availableFormats: ['book', 'comic', 'ebook', 'eaudiobook'],
      formatLabels: { book: 'Book', comic: 'Comic', ebook: 'eBook', eaudiobook: 'eAudiobook' },
      formatRules: {
        book: {
          messageBehavior: 'none',
          fields: {
            title: { mode: 'required', label: 'Title' },
            author: { mode: 'optional', label: 'Author' },
            identifier: { mode: 'optional', label: 'Identifier' },
            publication: { mode: 'optional', label: 'Publication timing' }
          },
          customFields: { audience: { mode: 'required', label: 'Who is it for?' } }
        },
        comic: {
          messageBehavior: 'none',
          fields: {
            title: { mode: 'required', label: 'Comic title' },
            author: { mode: 'hidden', label: 'Author' },
            identifier: { mode: 'hidden', label: 'Identifier' },
            publication: { mode: 'required', label: 'Publication timing' }
          },
          customFields: {}
        },
        ebook: {
          messageBehavior: 'ebookMessage',
          fields: {
            title: { mode: 'required', label: 'eBook title' },
            author: { mode: 'required', label: 'eBook author' },
            identifier: { mode: 'optional', label: 'Identifier' },
            publication: { mode: 'optional', label: 'Publication timing' }
          },
          customFields: { audience: { mode: 'required', label: 'Who is it for?' } }
        },
        eaudiobook: {
          messageBehavior: 'none',
          fields: {
            title: { mode: 'required', label: 'eAudiobook title' },
            author: { mode: 'required', label: 'eAudiobook author' },
            identifier: { mode: 'optional', label: 'Identifier' },
            publication: { mode: 'optional', label: 'Publication timing' }
          },
          customFields: { audience: { mode: 'required', label: 'Who is it for?' } }
        }
      },
      publicationOptions: ['not_published', 'published'],
      additionalFieldDefinitions: [{
        key: 'audience', type: 'select', label: 'Audience', helpText: 'Choose an audience.',
        options: [{ id: 'adult', label: 'Adult', enabled: true }]
      }],
      allowPatronAutoholdOptOut: false,
      ebookMessage: 'Use the library eBook collection.\n\nLearn more:\nhttps://example.org/help',
      eaudiobookMessage: ''
    };
    const createdRequest = {
      id: '9007199254740993', version: 'request-version', title: 'Staff title', author: 'Author',
      barcode: '20000000000001', nameFirst: 'Alex', nameLast: 'Example', email: 'alex@example.org',
      libraryOrgId: 2, libraryOrgName: 'Test Library', status: 'suggestion', format: 'eaudiobook', formatLabel: 'eAudiobook',
      identifier: null, bibid: null, publication: 'not_published', preferredPickupBranchId: 101,
      preferredPickupBranchName: 'Main Library', workflowTags: [], capabilities: {}
    };
    let created = false;
    let suggestionRequests = 0;
    let duplicateNextSuggestion = false;
    let partialDuplicateNextSuggestion = false;
    let rejectNextSuggestion = false;
    let expireNextSuggestion = false;
    let malformedNextSuggestion = false;
    let currentPickupAtLookup = 101;
    let staleLookupResolve = null;
    let delayNextConfigurationRefresh = false;
    let configurationRefreshResolve = null;
    global.fetch = async (url, options = {}) => {
      requests.push({ url, options });
      if (url.endsWith('/session')) {
        return response(200, { authenticated: true, accessAllowed: true, antiforgeryToken: 'suggestion-af', staff });
      }
      if (url.endsWith('/title-requests/queue')) {
        const query = JSON.parse(options.body);
        return response(200, titleQueuePage(query, { scope: query.scope, organizations, items: created ? [createdRequest] : [] }));
      }
      if (url.endsWith('/suggestion-configuration?libraryOrgId=2')) {
        const configured = response(200, { libraryOrgId: 2, libraryOrgName: 'Test Library', configuration });
        if (delayNextConfigurationRefresh) {
          delayNextConfigurationRefresh = false;
          return new Promise(resolve => { configurationRefreshResolve = () => resolve(configured); });
        }
        return configured;
      }
      if (url.endsWith('/api/asap/config?libraryOrgId=2')) return response(200, configuration);
      if (url.endsWith('/patron-lookup')) {
        const body = JSON.parse(options.body);
        if (!body.barcode && body.query === 'old') {
          return new Promise(resolve => {
            staleLookupResolve = () => resolve(response(200, {
              status: 'verified', libraryOrgId: 2, libraryOrgName: 'Test Library',
              searchLibraryLimited: true, matches: [], patron: {
                patron: {
                  barcode: '30000000000001', name: 'Stale Patron', patronOrganizationId: 2,
                  homeLibraryOrganizationId: 2, homeLibraryOrganizationName: 'Test Library'
                },
                email: 'stale@example.org', currentPreferredPickupBranchId: 101,
                currentPreferredPickupBranchName: 'Main Library',
                pickupBranches: [{ id: 101, label: 'Main Library' }],
                pickupWarning: null, pickupOptionsUnavailable: false, libraryOrgId: 2,
                libraryOrgName: 'Test Library', searchLibraryLimited: true
              }
            }));
          });
        }
        if (!body.barcode) {
          return response(200, {
            status: 'multiple_matches', libraryOrgId: 2, libraryOrgName: 'Test Library',
            searchLibraryLimited: true, matches: [
              { barcode: '20000000000001', name: 'Alex Example', homeLibraryOrganizationId: 2, homeLibraryOrganizationName: 'Test Library' },
              { barcode: '20000000000002', name: 'Avery Example', homeLibraryOrganizationId: 2, homeLibraryOrganizationName: 'Test Library' }
            ]
          });
        }
        return response(200, {
          status: 'verified', libraryOrgId: 2, libraryOrgName: 'Test Library', searchLibraryLimited: true,
          matches: [], patron: {
            patron: {
              barcode: body.barcode, name: 'Alex Example', patronOrganizationId: 2,
              homeLibraryOrganizationId: 2, homeLibraryOrganizationName: 'Test Library'
            },
            email: 'alex@example.org', currentPreferredPickupBranchId: currentPickupAtLookup,
            currentPreferredPickupBranchName: 'Main Library',
            pickupBranches: [{ id: 101, label: 'Main Library' }, { id: 102, label: 'North Branch' }],
            pickupWarning: null, pickupOptionsUnavailable: false, libraryOrgId: 2,
            libraryOrgName: 'Test Library', searchLibraryLimited: true
          }
        });
      }
      if (url.endsWith('/bib-lookup')) {
        return response(200, {
          status: 'found', bibId: 9001, title: 'Catalog title', author: 'Catalog author',
          identifier: '9780000000001', publication: '2026', format: 'Book'
        });
      }
      if (url.endsWith('/suggestions') || (url.endsWith('/title-requests') && options.method === 'POST')) {
        suggestionRequests += 1;
        if (expireNextSuggestion) {
          expireNextSuggestion = false;
          return response(401, { code: 'staff_session_invalid' });
        }
        const body = JSON.parse(options.body);
        assert.equal(body.libraryOrgId, 2);
        assert.equal(body.barcode, '20000000000001');
        assert.equal(body.currentPreferredPickupBranchObservedAtLoad, true);
        assert.equal(body.currentPreferredPickupBranchIdAtLoad, currentPickupAtLookup);
        assert.equal(body.customFields.audience, 'adult');
        assert.equal(body.verifiedBibId, null);
        assert.equal(body.emailPatronConfirmation, false);
        if (!created) assert.equal(body.autohold, false);
        if (rejectNextSuggestion) {
          rejectNextSuggestion = false;
          currentPickupAtLookup = body.preferredPickupBranchId;
          return response(409, {
            code: 'request_not_created_pickup_changed',
            pickupPreferenceChanged: true,
            reasonCode: 'submission_configuration_changed',
            message: 'The suggestion was not created, but the patron\'s preferred pickup location was changed successfully. Submission settings changed.'
          });
        }
        if (malformedNextSuggestion) {
          malformedNextSuggestion = false;
          return {
            ...response(201, null),
            json: async () => { throw new SyntaxError('Malformed accepted response'); }
          };
        }
        if (duplicateNextSuggestion) {
          duplicateNextSuggestion = false;
          return response(409, {
            message: 'This patron already has a suggestion for this catalog BIB.',
            duplicate: { id: '9007199254740995', matchType: 'bibid' }
          });
        }
        if (partialDuplicateNextSuggestion) {
          partialDuplicateNextSuggestion = false;
          return response(409, {
            code: 'request_not_created_pickup_changed',
            pickupPreferenceChanged: true,
            message: 'The suggestion was not created, but the patron\'s preferred pickup location was changed successfully. An existing suggestion was found.',
            conflictTitle: 'Already Submitted',
            conflictMessage: 'An existing suggestion was found.',
            duplicate: { id: '9007199254740993', matchType: 'title_format', requestUrl: '/staff/?request=9007199254740993' }
          });
        }
        created = true;
        return response(201, {
          id: '9007199254740993', successTitle: 'Created', successMessage: 'Created',
          notificationStatus: 'not_requested', libraryOrgId: 2,
          requestUrl: '/staff/?request=9007199254740993'
        });
      }
      if (new URL(url, 'http://localhost').pathname.endsWith('/title-requests/9007199254740993')) return response(200, createdRequest);
      if (url.includes('/research-configuration')) return response(200, { externalSearchProviders: [] });
      throw new Error(`Unexpected request ${url}`);
    };

    const workflow = await import(pathToFileURL(path.join(temporary, 'staff/js/workflow.js')).href);
    let workflowApp = workflow.createWorkflowApp();
    await workflowApp.start();
    document.getElementById('new-suggestion').click();
    await until(() => document.getElementById('staff-suggestion-dialog').open, 'new suggestion dialog must open');
    const scope = document.querySelector('#staff-suggestion-body select[aria-label="Servicing library"]');
    assert.equal(scope.value, '', 'super-admin flow must require an explicit target library');
    scope.value = '2';
    scope.dispatchEvent(new dom.window.Event('change'));
    const query = document.querySelector('#staff-suggestion-body input[type="search"]');
    query.value = 'old';
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => staleLookupResolve, 'first lookup must be in flight');
    query.value = 'Alex';
    query.dispatchEvent(new dom.window.Event('input'));
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.querySelectorAll('.staff-suggestion-candidate').length === 2, 'latest lookup must render current matches');
    staleLookupResolve();
    await settle();
    assert.equal(document.querySelectorAll('.staff-suggestion-candidate').length, 2,
      'stale lookup completion must not replace the current matches');
    query.value = 'Alex';
    document.querySelector('.staff-suggestion-candidate').click();
    await until(() => document.querySelector('.staff-suggestion-fields input[maxlength="500"]'), 'verified patron form must render');
    assert.ok([...document.querySelectorAll('#staff-suggestion-body label')]
      .some(label => label.textContent.includes('Who is it for?')),
    'format-specific custom-field label overrides must be rendered');
    const format = document.querySelector('#staff-suggestion-body select[aria-label="Material format"]');
    assert.deepEqual([...format.options].map(option => option.value), ['', 'book', 'comic', 'eaudiobook'],
      'Only enabled submission formats remain, in configured order, with their configured labels.');
    assert.equal(format.value, 'book', 'The first eligible format is selected by default.');
    assert.equal(format.options[0].textContent, 'Choose a material format');
    format.value = 'eaudiobook';
    format.dispatchEvent(new dom.window.Event('change'));
    const author = document.querySelectorAll('.staff-suggestion-fields input[maxlength="500"]')[1];
    author.value = 'Staff author';
    assert.equal(document.querySelector('#staff-suggestion-actions button[type="submit"]').disabled, false,
      'A submission-enabled digital format remains available.');
    assert.equal(format.value, 'eaudiobook');
    format.value = 'comic';
    format.dispatchEvent(new dom.window.Event('change'));
    assert.equal(document.querySelector('#staff-suggestion-body input[aria-label="Author"]'), null,
      'hidden format fields must be removed from the active editor');
    assert.ok([...document.querySelectorAll('#staff-suggestion-body label')]
      .some(label => label.textContent.includes('Comic title')));
    assert.equal([...document.querySelectorAll('#staff-suggestion-body select')]
      .some(control => control.getAttribute('aria-label')?.startsWith('Audience')), false,
    'hidden custom fields must not remain visible after a format change');
    format.value = 'book';
    format.dispatchEvent(new dom.window.Event('change'));
    assert.ok([...document.querySelectorAll('#staff-suggestion-body label')]
      .some(label => label.textContent.includes('Who is it for?')));
    assert.equal([...format.options].some(option => option.value === 'ebook'), false,
      'Referral-only eBook formats are not offered in the staff creation form.');
    assert.ok([...document.querySelectorAll('#staff-suggestion-body button')]
      .some(button => button.textContent.includes('Search Polaris catalog')));
    const autohold = [...document.querySelectorAll('.staff-suggestion-fields label')]
      .find(label => label.textContent.includes('Automatically place hold'))?.querySelector('input');
    assert.ok(autohold);
    assert.equal(autohold.disabled, false, 'staff AutoHold stays enabled when patron opt-out is disabled');
    autohold.checked = false;
    document.querySelector('.staff-suggestion-fields .polaris-edit-tools button').click();
    await until(() => document.getElementById('polaris-dialog').open, 'staff form must reuse the Task 01 Polaris dialog');
    document.getElementById('close-polaris').click();
    const title = document.querySelector('.staff-suggestion-fields input[maxlength="500"]');
    title.value = 'Staff title';
    const audience = [...document.querySelectorAll('.staff-suggestion-fields select')]
      .find(control => control.getAttribute('aria-label')?.startsWith('Who is it for?'));
    assert.ok(audience, 'configured custom field must be visible');
    audience.value = 'adult';
    const publication = [...document.querySelectorAll('.staff-suggestion-fields select')]
      .find(control => control.labels?.[0]?.textContent.includes('Publication timing'));
    publication.value = 'not_published';
    const pickupChoice = document.querySelector('.staff-suggestion-fields select[aria-label="Preferred pickup location"]');
    pickupChoice.value = '102';
    const notes = document.querySelector('.staff-suggestion-fields textarea');
    notes.value = 'Retain these staff notes';
    const titleBeforeRejection = title.value;
    rejectNextSuggestion = true;
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => suggestionRequests === 1 && document.getElementById('staff-suggestion-status').textContent.includes('settings changed'),
      'a stale format configuration must produce actionable guidance');
    assert.equal(document.querySelector('#staff-suggestion-actions button[type="submit"]').disabled, true,
      'A rejected stale format cannot be resubmitted by the error finalizer.');
    assert.equal(document.activeElement.textContent.includes('Refresh eligible formats'), true,
      'A confirmed pickup change moves focus to the recovery action.');
    assert.match(document.getElementById('staff-suggestion-status').textContent, /pickup preference changed successfully/i);
    assert.match(document.querySelector('#staff-suggestion-pickup-update-notice').textContent, /changed to North Branch/i);
    assert.equal(title.value, titleBeforeRejection, 'The title draft must survive configuration rejection.');
    assert.equal(notes.value, 'Retain these staff notes', 'Staff notes survive configuration rejection.');
    assert.equal(format.value, 'book', 'The stale format selection remains visible until current settings load.');
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(suggestionRequests, 1, 'A stale format is not sent again before explicit refresh.');
    configuration.formatRules.book.messageBehavior = 'ebookMessage';
    configuration.publicationOptions = ['published', 'coming_soon'];
    const formatRefresh = [...document.querySelectorAll('#staff-suggestion-body button')]
      .find(button => button.textContent.includes('Refresh eligible formats'));
    assert.ok(formatRefresh, 'Configuration rejection exposes a refresh action.');
    delayNextConfigurationRefresh = true;
    formatRefresh.click();
    await until(() => configurationRefreshResolve, 'the settings refresh must remain pending for the race regression');
    publication.value = 'published';
    publication.dispatchEvent(new dom.window.Event('change'));
    configurationRefreshResolve();
    await until(() => !formatRefresh.disabled && format.options.length === 3,
      'the refreshed options must exclude the now referral-only book format');
    assert.equal(format.value, '', 'A no-longer-eligible selection is cleared instead of silently replaced.');
    assert.equal(format.options[1].value, 'comic');
    assert.equal(format.options[2].value, 'eaudiobook');
    assert.equal(title.value, titleBeforeRejection, 'Refreshing formats must retain other draft values.');
    assert.equal(notes.value, 'Retain these staff notes', 'Refreshing formats must retain staff notes.');
    assert.deepEqual([...publication.options].map(option => option.value), ['', 'published', 'coming_soon'],
      'The refreshed publication options retain the blank choice and all current alternatives.');
    assert.equal([...publication.options].some(option => option.value === 'not_published'), false,
      'A publication option removed or disabled in current settings is no longer selectable.');
    assert.equal(publication.value, 'published',
      'A valid publication selection made while refresh is pending must survive the response.');
    assert.equal(publication.labels[0].querySelector('[role="status"]').hidden, true,
      'A still-valid selection does not require reselection.');
    format.value = 'eaudiobook';
    format.dispatchEvent(new dom.window.Event('change'));
    document.querySelectorAll('.staff-suggestion-fields input[maxlength="500"]')[1].value = 'Staff author';
    const refreshedAudience = [...document.querySelectorAll('.staff-suggestion-fields select')]
      .find(control => control.getAttribute('aria-label')?.startsWith('Who is it for?'));
    assert.equal(refreshedAudience.value, 'adult', 'Visible custom-field draft values survive the refresh.');
    assert.equal(document.querySelector('#staff-suggestion-actions button[type="submit"]').disabled, false,
      'A current publication selection preserved through refresh allows submission.');
    format.value = 'comic';
    format.dispatchEvent(new dom.window.Event('change'));
    assert.equal(publication.required, true, 'The current format rule keeps publication required.');
    publication.value = '';
    publication.dispatchEvent(new dom.window.Event('change'));
    assert.equal(publication.checkValidity(), false, 'A required publication field rejects the blank choice.');
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(suggestionRequests, 1, 'A required blank publication value is not submitted.');
    format.value = 'eaudiobook';
    format.dispatchEvent(new dom.window.Event('change'));
    document.querySelectorAll('.staff-suggestion-fields input[maxlength="500"]')[1].value = 'Staff author';
    assert.equal(publication.required, false, 'The optional publication rule allows an explicit clear.');
    assert.equal(document.querySelector('#staff-suggestion-actions button[type="submit"]').disabled, false,
      'An optional clear releases the re-selection guard.');
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => suggestionRequests === 2, 'double submit after reselection must make one new request');
    assert.equal(requests.filter(item => item.url.endsWith('/suggestions')).length, 2);
    assert.equal(JSON.parse(requests.filter(item => item.url.endsWith('/suggestions'))[1].options.body).format, 'eaudiobook',
      'The explicitly selected eligible digital format is submitted unchanged.');
    const corrected = JSON.parse(requests.filter(item => item.url.endsWith('/suggestions'))[1].options.body);
    assert.equal(corrected.currentPreferredPickupBranchIdAtLoad, 102,
      'A corrected submission uses the pickup preference confirmed by the first partial-success response.');
    assert.equal(corrected.preferredPickupBranchId, 102, 'The corrected submission does not reverse the pickup change.');
    assert.equal(corrected.publication, null, 'An explicitly cleared optional publication value is submitted as null.');
    await until(() => !document.getElementById('staff-suggestion-dialog').open, 'successful creation must close the dialog');
    assert.match(document.getElementById('app-status').textContent, /9007199254740993/);
    assert.match(document.getElementById('app-status').textContent, /No confirmation email was requested/);
    assert.equal(requests.filter(item => item.url.endsWith('/catalog-search')).length, 0);
    configuration.formatRules.book.messageBehavior = 'none';
    configuration.publicationOptions = ['not_published', 'published'];
    currentPickupAtLookup = 101;

    document.getElementById('new-suggestion').click();
    currentPickupAtLookup = null;
    await until(() => document.getElementById('staff-suggestion-dialog').open, 'session-expiry suggestion dialog must open');
    const expiryScope = document.querySelector('#staff-suggestion-body select[aria-label="Servicing library"]');
    expiryScope.value = '2';
    expiryScope.dispatchEvent(new dom.window.Event('change'));
    const expiryQuery = document.querySelector('#staff-suggestion-body input[type="search"]');
    expiryQuery.value = '20000000000001';
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.querySelectorAll('.staff-suggestion-candidate').length === 2,
      'session-expiry lookup must render the current patron candidates');
    document.querySelector('.staff-suggestion-candidate').click();
    await until(() => document.querySelector('.staff-suggestion-fields'), 'session-expiry form must render before submit');
    const pickup = document.querySelector('.staff-suggestion-fields select[aria-label="Preferred pickup location"]');
    pickup.value = '101';
    const expiryTitle = document.querySelector('.staff-suggestion-fields input[maxlength="500"]');
    expiryTitle.value = 'Session expiry suggestion';
    const expiryAudience = [...document.querySelectorAll('.staff-suggestion-fields select')]
      .find(control => control.getAttribute('aria-label')?.startsWith('Who is it for?'));
    expiryAudience.value = 'adult';
    duplicateNextSuggestion = true;
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.querySelector('.staff-suggestion-conflict'), 'BIB duplicate must render a conflict');
    assert.match(document.querySelector('.staff-suggestion-conflict').textContent, /catalog BIB/);
    partialDuplicateNextSuggestion = true;
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.querySelector('.staff-suggestion-conflict')?.textContent.includes('Pickup changed'),
      'post-pickup duplicate must render the partial warning');
    assert.match(document.getElementById('staff-suggestion-status').textContent, /not created.*changed successfully/);
    assert.match(document.querySelector('.staff-suggestion-conflict').textContent, /9007199254740993/);
    document.querySelector('.staff-suggestion-conflict button').click();
    await until(() => requests.some(item =>
      new URL(item.url, 'http://localhost').pathname.endsWith('/title-requests/9007199254740993')),
      'exact bigint duplicate action must open the existing request');
    await until(() => document.getElementById('request-dialog').open && !document.getElementById('staff-suggestion-dialog').open,
      'duplicate detail owns the view before starting another suggestion');

    document.getElementById('new-suggestion').click();
    await until(() => document.querySelector('#staff-suggestion-body select[aria-label="Servicing library"]'), 'next suggestion owns its lookup stage');
    const sessionScope = document.querySelector('#staff-suggestion-body select[aria-label="Servicing library"]');
    sessionScope.value = '2';
    sessionScope.dispatchEvent(new dom.window.Event('change'));
    const sessionQuery = document.querySelector('#staff-suggestion-body input[type="search"]');
    sessionQuery.value = '20000000000001';
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.querySelectorAll('.staff-suggestion-candidate').length === 2,
      'session-expiry lookup must render patron candidates');
    document.querySelector('.staff-suggestion-candidate').click();
    await until(() => document.querySelector('.staff-suggestion-fields'), 'session-expiry form must render');
    document.querySelector('.staff-suggestion-fields select[aria-label="Preferred pickup location"]').value = '101';
    document.querySelector('.staff-suggestion-fields input[maxlength="500"]').value = 'Session expiry suggestion';
    [...document.querySelectorAll('.staff-suggestion-fields select')]
      .find(control => control.getAttribute('aria-label')?.startsWith('Who is it for?')).value = 'adult';
    expireNextSuggestion = true;
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.getElementById('workspace').hidden, 'session expiry must hide the staff workspace');
    assert.equal(document.getElementById('staff-suggestion-dialog').open, false,
      'session expiry must close an in-flight suggestion dialog');
    assert.equal(document.getElementById('signed-out').hidden, false);
    assert.equal(document.getElementById('signed-out-message').textContent,
      'Your staff session ended or no longer has access. Sign in again.');

    workflowApp.dispose();
    dom.window.close();
    dom = new JSDOM(fs.readFileSync(path.join(temporary, 'staff/index.html'), 'utf8'), {
      url: 'https://localhost/staff/',
      pretendToBeVisual: true
    });
    global.window = dom.window;
    global.document = dom.window.document;
    global.FormData = dom.window.FormData;
    global.URLSearchParams = dom.window.URLSearchParams;
    global.Node = dom.window.Node;
    global.HTMLElement = dom.window.HTMLElement;
    global.DOMParser = dom.window.DOMParser;
    require('./helpers/confirmation.cjs').answerConfirmations(dom.window, () => true);
    dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    dom.window.gridjs = require(path.join(frontend, 'vendor/gridjs/6.2.0/gridjs.umd.js'));
    currentPickupAtLookup = 101;
    malformedNextSuggestion = true;
    const attemptsBeforeUnconfirmed = suggestionRequests;
    workflowApp = workflow.createWorkflowApp();
    await workflowApp.start();

    document.getElementById('new-suggestion').click();
    await until(() => document.getElementById('staff-suggestion-dialog').open, 'uncertain suggestion dialog must open in a fresh page context');
    const uncertainScope = document.querySelector('#staff-suggestion-body select[aria-label="Servicing library"]');
    uncertainScope.value = '2';
    uncertainScope.dispatchEvent(new dom.window.Event('change'));
    const uncertainQuery = document.querySelector('#staff-suggestion-body input[type="search"]');
    uncertainQuery.value = '20000000000001';
    document.getElementById('staff-suggestion-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => document.querySelectorAll('.staff-suggestion-candidate').length === 2,
      'uncertain suggestion lookup must render current patron candidates');
    document.querySelector('.staff-suggestion-candidate').click();
    await until(() => document.querySelector('.staff-suggestion-fields'), 'uncertain suggestion form must render');
    document.querySelector('.staff-suggestion-fields select[aria-label="Preferred pickup location"]').value = '101';
    document.querySelector('.staff-suggestion-fields input[maxlength="500"]').value = 'Unconfirmed suggestion';
    [...document.querySelectorAll('.staff-suggestion-fields select')]
      .find(control => control.getAttribute('aria-label')?.startsWith('Who is it for?')).value = 'adult';
    const detailReadsBeforeUnconfirmed = requests.filter(item =>
      new URL(item.url, 'http://localhost').pathname.endsWith('/title-requests/9007199254740993')).length;
    const uncertainForm = document.getElementById('staff-suggestion-form');
    uncertainForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await until(() => suggestionRequests === attemptsBeforeUnconfirmed + 1,
      'HTTP 201 malformed JSON must reach exactly one real suggestion POST');
    await until(() => /unconfirmed/i.test(document.getElementById('staff-suggestion-status').textContent),
      'malformed accepted response must be presented as an unconfirmed attempt');
    const uncertainSubmit = document.querySelector('#staff-suggestion-actions button[type="submit"]');
    assert.equal(uncertainForm.inert, true, 'the submitted form stays locked until the outcome is reviewed');
    assert.equal(uncertainSubmit.disabled, true, 'the uncertain attempt cannot be submitted again immediately');
    uncertainForm.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(suggestionRequests, attemptsBeforeUnconfirmed + 1,
      'an uncertain 201 response cannot trigger a duplicate POST');
    assert.equal(document.getElementById('staff-suggestion-dialog').open, true);
    assert.equal(document.getElementById('signed-out').hidden, true);
    assert.equal(requests.filter(item =>
      new URL(item.url, 'http://localhost').pathname.endsWith('/title-requests/9007199254740993')).length,
    detailReadsBeforeUnconfirmed, 'an unconfirmed attempt is not navigated as a created request');
    workflowApp.dispose();
    console.log('Staff suggestion UI workflow, explicit scope, Polaris reuse, and double-submit checks passed');
  } finally {
    dom?.window.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
