const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { JSDOM } = require('jsdom');

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, statusText: 'OK', json: async () => body };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

(async () => {
  const root = path.join(__dirname, '..');
  const frontend = path.join(root, 'src', 'Asap.Web', 'Frontend');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-email-admin-'));
  fs.cpSync(path.join(frontend, 'staff'), path.join(temporary, 'staff'), { recursive: true });
  fs.cpSync(path.join(frontend, 'shared'), path.join(temporary, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}\n');
  try {
    const { createSettingsController } = await import(pathToFileURL(path.join(temporary, 'staff', 'js', 'settings.js')).href);
    const dom = new JSDOM(fs.readFileSync(path.join(frontend, 'staff', 'index.html'), 'utf8'), {
      url: 'https://reviewer:secret@devasap.clcohio.org:8443/staff/?stage=settings&settingsScope=system#settings-start'
    });
    global.window = dom.window;
    global.document = dom.window.document;
    global.FormData = dom.window.FormData;
    global.Node = dom.window.Node;
    document.getElementById('settings-view').hidden = false;
    document.getElementById('workspace').hidden = false;
    require('./helpers/confirmation.cjs').answerConfirmations(window, () => true);

    let version = 1;
    let fromName = 'System';
    let staffUrl = 'https://staff.example.org';
    const systemLinks = { leapBibUrlPattern: 'https://leap.example.test/#bib/{{bibid}}?item={{title}}' };
    let hasToken = true;
    let excludedPromotionToms = ['ebk', 'aeb'];
    let tomsUnavailable = false;
    const organizations = [
      { id: 1, name: 'System', organizationCodeId: 1, parentOrganizationId: null, isActive: true, version: 'org-system-v1' },
      { id: 2, name: 'Library Two', organizationCodeId: 2, parentOrganizationId: 1, isActive: true, version: 'org-two-v1' },
      { id: 3, name: 'Library Three', organizationCodeId: 2, parentOrganizationId: 1, isActive: false, version: 'org-three-v1' }
    ];
    let organizationResponse = { code: 'ok', data: organizations };
    const saved = [];
    const template = {
      id: '9007199254740993', organizationId: '1', templateKey: 'suggestion_submitted',
      subject: '  Hello {{name}}  ', body: '  Body\r\n{{title}}  ', enabled: true, isCustom: false
    };
    const staffPlaceholderExamples = {
      recipientName: ['Staff recipient name', 'Name of the staff member receiving the message.', 'Casey Staff'],
      actorName: ['Actor name', 'Staff member who performed the action.', 'Morgan Staff'],
      assigneeName: ['Assignee name', 'Staff member assigned to the record.', 'Casey Staff'],
      libraryName: ['Library name', 'Library that owns the record or summary data.', 'Library Two'],
      requestId: ['Title request ID', 'Title request identifier.', '9007199254740993'],
      taskId: ['Additional-copy task ID', 'Additional-copy task identifier.', '9007199254740994'],
      bibId: ['BIB ID', 'Polaris BIB ID when present.', '123456'],
      title: ['Requested title', 'Title or task title.', 'Example title'],
      author: ['Author or creator', 'Author or creator when available.', 'Example creator'],
      researchLinks: ['Catalog and research links', 'Available searches.', ''],
      identifier: ['ISBN/UPC', 'Recorded ISBN/UPC.', '012345678X'],
      publication: ['Publication', 'Recorded publication.', 'October 15, 2026'],
      submissionDate: ['Submission date', 'Original submission.', 'November 5, 2026'],
      taskCreatedDate: ['Task creation date', 'Task creation.', 'November 6, 2026'],
      assignmentDate: ['Assignment date', 'Current assignment.', 'November 7, 2026'],
      assignmentStatus: ['Assignment status', 'Assignment at submission.', 'Auto-assigned to Casey Reed'],
      daysOpen: ['Days open', 'Local calendar days.', '2'],
      autoHold: ['Automatic hold requested', 'Preference.', 'Yes'],
      leapBibUrl: ['LEAP BIB URL', 'Verified record.', 'https://leap.example.org/record/123456'],
      format: ['Material format', 'Material format when available.', 'Print'],
      requestUrl: ['Request or task URL', 'Link to this exact request or task.', 'https://staff.example.org/staff/?request=9007199254740993&stage=suggestion&scope=2'],
      periodStart: ['Period start', 'First business date in the summary.', '2026-11-05'],
      periodEnd: ['Period end', 'Last business date in the summary.', '2026-11-11'],
      submissionCount: ['Active suggestion count', 'Number of active suggestions.', '1'],
      myAssignedSubmissionCount: ['Suggestions assigned to you', 'Your active suggestions.', '1'],
      unassignedSubmissionCount: ['Unassigned suggestions', 'Suggestions awaiting assignment.', '0'],
      oldestSubmissionDays: ['Oldest suggestion (days)', 'Calendar days since creation.', '12'],
      submissionItems: ['Suggestion samples', 'Recent suggestions with their own links.', '1. Example title'],
      purchaseCount: ['Purchase awaiting BIB count', 'Approved purchases without a BIB.', '0'],
      purchaseItems: ['Purchase samples', 'Recent purchases with their own links.', 'None'],
      additionalCopyCount: ['Additional-copy task count', 'Number of open additional-copy tasks.', '1'],
      myAssignedAdditionalCopyCount: ['Additional-copy tasks assigned to you', 'Your open tasks.', '0'],
      unassignedAdditionalCopyCount: ['Unassigned additional-copy tasks', 'Tasks awaiting assignment.', '1'],
      oldestAdditionalCopyDays: ['Oldest additional-copy task (days)', 'Calendar days since creation.', '0'],
      additionalCopyItems: ['Additional-copy samples', 'Recent tasks with their own links.', '1. Example copy — 123456'],
      submissionQueueUrl: ['Submission queue URL', 'Queue for active suggestions.', 'https://staff.example.org/staff/?stage=submitted&scope=2'],
      purchaseQueueUrl: ['Purchase queue URL', 'Queue for purchases awaiting BIBs.', 'https://staff.example.org/staff/?stage=purchased_waiting_for_bib&scope=2'],
      additionalCopiesQueueUrl: ['Additional-copies queue URL', 'Queue for additional-copy tasks.', 'https://staff.example.org/staff/?stage=additional_copies&scope=2']
    };
    const staffDefinitionSeeds = [
      ['staff_title_assignment', 'Title request assigned', 'Sent when a staff member explicitly assigns a title request.',
        ['recipientName', 'actorName', 'assigneeName', 'libraryName', 'requestId', 'bibId', 'title', 'author', 'format', 'identifier', 'publication', 'submissionDate', 'assignmentDate', 'daysOpen', 'autoHold', 'leapBibUrl', 'researchLinks', 'requestUrl']],
      ['staff_new_patron_request', 'New patron purchase request', 'Sent to subscribed staff unless they receive an automatic assignment email for the same submission.',
        ['recipientName', 'libraryName', 'requestId', 'title', 'author', 'format', 'identifier', 'publication', 'submissionDate', 'researchLinks', 'requestUrl', 'autoHold', 'assignmentStatus']],
      ['staff_automatic_assignment', 'Automatic assignment', 'Sent to opted-in staff when a format rule assigns them an active request.',
        ['recipientName', 'libraryName', 'requestId', 'title', 'author', 'format', 'identifier', 'publication', 'submissionDate', 'researchLinks', 'requestUrl']],
      ['staff_purchase_reminder', 'Purchase reminder', 'Sent when staff request a reminder while recording a purchase.',
        ['recipientName', 'actorName', 'libraryName', 'requestId', 'bibId', 'title', 'author', 'format', 'identifier', 'publication', 'submissionDate', 'daysOpen', 'leapBibUrl', 'researchLinks', 'requestUrl']],
      ['staff_additional_copy_reminder', 'Additional-copy reminder', 'Sent when staff request a reminder after creating an additional-copy task.',
        ['recipientName', 'actorName', 'libraryName', 'requestId', 'bibId', 'title', 'author', 'format', 'identifier', 'publication', 'taskId', 'taskCreatedDate', 'daysOpen', 'leapBibUrl', 'researchLinks', 'requestUrl']],
      ['staff_additional_copy_assignment', 'Additional-copy task assigned', 'Sent when an additional-copy task is assigned to a staff member.',
        ['recipientName', 'actorName', 'assigneeName', 'libraryName', 'requestId', 'bibId', 'title', 'author', 'format', 'identifier', 'publication', 'taskId', 'taskCreatedDate', 'assignmentDate', 'daysOpen', 'leapBibUrl', 'researchLinks', 'requestUrl']],
      ['staff_weekly_summary', 'Weekly action summary', 'Weekly summary description from the test catalog.',
        ['recipientName', 'libraryName', 'periodStart', 'periodEnd', 'submissionCount', 'myAssignedSubmissionCount',
          'unassignedSubmissionCount', 'oldestSubmissionDays', 'submissionItems', 'purchaseCount', 'purchaseItems',
          'additionalCopyCount', 'myAssignedAdditionalCopyCount', 'unassignedAdditionalCopyCount', 'oldestAdditionalCopyDays',
          'additionalCopyItems', 'submissionQueueUrl', 'purchaseQueueUrl', 'additionalCopiesQueueUrl']]
    ];
    const staffTemplateDefinitions = staffDefinitionSeeds.map(([templateKey, displayName, whenSent, keys]) => ({
      templateKey, displayName, whenSent,
      placeholders: keys.map(key => {
        const [name, description, example] = staffPlaceholderExamples[key];
        return { key, name, description, example };
      })
    }));
    const staffTemplates = staffTemplateDefinitions.map((definition, index) => ({
      id: String(9007199254741000n + BigInt(index)), organizationId: '1', templateKey: definition.templateKey,
      subject: `${definition.displayName}: {{recipientName}}`,
      body: definition.templateKey === 'staff_additional_copy_reminder' ||
        definition.templateKey === 'staff_additional_copy_assignment'
        ? 'Task {{taskId}} for {{title}}. {{requestUrl}}'
        : ['staff_new_patron_request', 'staff_automatic_assignment'].includes(definition.templateKey)
          ? 'Hello {{recipientName}}. {{title}} at {{libraryName}}. {{requestUrl}}'
        : definition.templateKey === 'staff_weekly_summary'
          ? '{{periodStart}}–{{periodEnd}}: {{submissionCount}}. {{submissionItems}} {{submissionQueueUrl}}\n' +
            'Mine: {{myAssignedSubmissionCount}}/{{myAssignedAdditionalCopyCount}}. ' +
            'Unassigned: {{unassignedSubmissionCount}}/{{unassignedAdditionalCopyCount}}. Ages: {{oldestSubmissionDays}}/{{oldestAdditionalCopyDays}}'
          : 'Hello {{recipientName}}. {{actorName}} — {{title}} {{requestUrl}}',
      enabled: true, isCustom: false
    }));
    const additionalTemplates = [];
    const emptySet = { exists: false, values: [] };
    const data = () => ({
      orgId: 'system', version: `v${version}`,
      organization: { id: 1, name: 'System', active: true },
      stored: {
        systemSettings: { patronEmbedAllowedOrigins: [], ...systemLinks, staffUrl, enabledLibraryOrgIds: [2], libraryOrgIds: [2, 3] }, polaris: {},
        configuredSystem: {
          workflow: { excludedPromotionToms }, patron: {}, email: { fromAddress: 'system@example.org', fromName, hasPostmarkToken: hasToken },
          publicationOptions: emptySet, commonCreators: emptySet, allowedPatronCodeIds: emptySet,
          providers: [], formats: [], templates: [template, ...staffTemplates, ...additionalTemplates], branding: {}
        },
        libraryOverride: null, workflow: {}, patron: {}, email: {}, origins: [],
        publicationOptions: [], commonCreators: [], allowedPatronCodeIds: [], providers: [], formats: [],
        customFields: [], formatRules: [],
        templates: [template, ...staffTemplates, ...additionalTemplates], autoClaimRules: [], branding: {}
      },
      effective: { allowedPatronCodeIds: [], publicationOptions: [], commonCreators: [],
        externalSearchProviders: [], formats: [], customFields: [] },
      workflow: {}, ui_text: {},
      emails: { fromAddress: 'system@example.org', fromName, templates: [template] },
      patronCodeChoices: [],
      autoClaimStaff: [],
      templatePlaceholders: { suggestion_submitted: ['name', 'title'], rejected: ['name', 'title'] },
      staffTemplateDefinitions
    });
    global.fetch = async (url, options = {}) => {
      const requestUrl = String(url);
      if (requestUrl.endsWith('/api/asap/staff/session')) {
        return response(200, { authenticated: true, antiforgeryToken: 'test-token' });
      }
      if (requestUrl.includes('/api/asap/staff/settings?orgId=system')) return response(200, data());
      if (requestUrl === '/api/asap/staff/settings/email-preview' && options.method === 'POST') {
        const draft = JSON.parse(options.body);
        const weekly = draft.templateKey === 'staff_weekly_summary';
        const url = 'https://staff.example.org/staff/';
        const details = "1. Example title — O'Brien & D’Arcy\nView request: " + url +
          '?request=9007199254740993&stage=suggestion&scope=2';
        const workload = 'Mine: 1/0. Unassigned: 0/1. Ages: 12/0';
        const link = url + '?request=9007199254740993&stage=suggestion&scope=2';
        return response(200, weekly ? {
          subject: 'Weekly action summary: Casey Staff',
          bodyText: '2026-11-05–2026-11-11: 1. ' + details + ' ' + url + '?stage=submitted&scope=system\n' + workload,
          bodyHtml: '2026-11-05&#x2013;2026-11-11: 1. 1. Example title &#x2014; O&#x27;Brien &amp; D&#x2019;Arcy<br>' +
            '<a href="' + link.replaceAll('&', '&amp;') + '">View request 9007199254740993 in ASAP</a> ' +
            '<a href="' + url + '?stage=submitted&amp;scope=system">View new submissions</a><br>' + workload
        } : {
          subject: 'Title request assigned: Casey Staff', bodyText: 'Hello Casey Staff. Morgan Staff — Example title ' + link,
          bodyHtml: 'Hello Casey Staff. Morgan Staff &#x2014; Example title <a href="' +
            link.replaceAll('&', '&amp;') + '">View request in ASAP</a>'
        });
      }
      if (requestUrl.endsWith('/api/asap/staff/users')) return response(200, { users: [] });
      if (requestUrl.endsWith('/api/asap/staff/organizations')) return response(200, organizationResponse);
      if (requestUrl.includes('/api/asap/staff/polaris/promotion-toms?')) {
        return tomsUnavailable ? response(502, {}) : response(200, { data: [
          { searchCode: 'ebk', description: 'eBook' }, { searchCode: 'aeb', description: 'eAudiobook' },
          { searchCode: 'bks', description: 'Book' }
        ] });
      }
      if (requestUrl.includes('/api/asap/staff/polaris/patron-codes?')) return response(200, { code: 'ok', data: [] });
      if (requestUrl.endsWith('/api/asap/staff/settings')) {
        const payload = JSON.parse(options.body);
        saved.push(payload);
        if (Object.hasOwn(payload.workflow, 'excludedPromotionToms')) excludedPromotionToms = payload.workflow.excludedPromotionToms;
        for (const patch of payload.templates || []) {
          const staff = staffTemplates.find(item => item.templateKey === patch.templateKey);
          if (staff) Object.assign(staff, patch);
          const additional = additionalTemplates.find(item => item.templateKey === patch.templateKey);
          if (additional) Object.assign(additional, patch);
        }
        fromName = payload.email.fromName ?? fromName;
        Object.assign(systemLinks, payload.systemSettings);
        if (Object.hasOwn(payload.systemSettings || {}, 'staffUrl')) staffUrl = payload.systemSettings.staffUrl;
        if (payload.email.clearPostmarkToken) hasToken = false;
        version += 1;
        return response(200, { code: 'saved', data: { orgId: 'system', version: `v${version}` } });
      }
      throw new Error(`Unexpected request: ${requestUrl}`);
    };

    let announcementSequence = 0;
    const appStatus = document.getElementById('app-status');
    const announce = (message, kind = '') => {
      const sequence = ++announcementSequence;
      appStatus.textContent = message || '';
      appStatus.className = `status-message${kind ? ` ${kind}` : ''}`;
      return () => {
        if (sequence !== announcementSequence) return;
        announcementSequence++;
        appStatus.textContent = '';
        appStatus.className = 'status-message';
      };
    };
    const controller = createSettingsController({
      root: document.getElementById('settings-view'),
      tab: document.getElementById('settings-view-tab'),
      announce
    });
    controller.bind();
    controller.setStaff({ id: '1', tenantId: 'tenant', role: 'super_admin', organizationId: 1 });
    await controller.activate('templates');
    const staffUrlInput = document.getElementById('system-staff-url');
    const useCurrentStaffUrl = document.getElementById('use-current-staff-url');
    const staffUrlCandidate = document.getElementById('system-staff-url-candidate');
    const expectedCandidate = 'https://devasap.clcohio.org:8443/staff/';
    assert.strictEqual(staffUrlInput.value, 'https://staff.example.org', 'Loading a configured URL does not replace it with the candidate.');
    assert.strictEqual(staffUrlCandidate.textContent, `Current address candidate: ${expectedCandidate}`,
      'The preview uses the current HTTPS origin and port, without credentials, query, or hash.');
    assert.strictEqual(useCurrentStaffUrl.hidden, false);
    assert.strictEqual(controller.isDirty(), false, 'Displaying a candidate does not create a draft.');
    const postmarkTokenInput = document.getElementById('email-postmark-token');
    const clearPostmarkToken = document.getElementById('email-clear-postmark-token');
    const postmarkTokenStatus = document.getElementById('email-token-status');
    assert.strictEqual(postmarkTokenInput.value, '');
    assert.strictEqual(postmarkTokenInput.placeholder, '********');
    assert.strictEqual(postmarkTokenInput.getAttribute('aria-describedby'), 'email-token-status');
    assert.strictEqual(postmarkTokenStatus.getAttribute('role'), 'status');
    assert.strictEqual(postmarkTokenStatus.getAttribute('aria-live'), 'polite');
    assert.strictEqual(postmarkTokenStatus.textContent,
      'A system Postmark token is stored. Leave blank to keep it; enter a new token to replace it.');
    postmarkTokenInput.focus(); postmarkTokenInput.blur();
    assert.strictEqual(controller.isDirty(), false, 'Focusing and leaving Postmark does not create a draft.');
    staffUrl = '';
    assert.strictEqual(await controller.load({ silent: true }), true);
    assert.strictEqual(staffUrlInput.value, '', 'A blank saved URL remains blank until the action is selected.');
    assert.strictEqual(controller.isDirty(), false);
    staffUrl = 'https://staff.example.org';
    assert.strictEqual(await controller.load({ silent: true }), true);
    assert.strictEqual(staffUrlInput.value, staffUrl, 'Reloading a configured URL does not apply the candidate.');
    document.getElementById('email-submit-subject').disabled = true;
    assert.strictEqual(await controller.load({ silent: true }), true);
    assert.strictEqual(document.getElementById('email-submit-subject').disabled, false,
      'Repopulating System templates restores controls previously disabled by library inheritance.');
    assert.strictEqual(document.getElementById('email-postmark-token').value, '');
    assert.strictEqual(document.getElementById('email-token-status').textContent.includes('stored'), true);
    const card = document.querySelector('[data-template-key="suggestion_submitted"]');
    const openCard = () => {
      const toggle = card.querySelector('[data-template-toggle]');
      if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
    };
    openCard();
    const trigger = document.getElementById('email-submit-subject').closest('.settings-template-field')
      .querySelector('.template-placeholder-trigger');
    trigger.click();
    const popup = document.getElementById(trigger.getAttribute('aria-controls'));
    assert.deepStrictEqual([...popup.querySelectorAll('[data-placeholder-key]')]
      .map(button => button.dataset.placeholderKey), ['name', 'title']);
    assert.strictEqual(popup.querySelector('details, summary, dl'), null);
    for (const button of popup.querySelectorAll('[data-placeholder-key]')) {
      const description = document.getElementById(button.getAttribute('aria-describedby'));
      assert.strictEqual(button.contains(description), true);
      assert.match(description.textContent, /Example: /);
    }
    assert.strictEqual(controller.isDirty(), false);
    const subject = document.getElementById('email-submit-subject');
    subject.focus();
    subject.setSelectionRange(2, 2);
    subject.dispatchEvent(new dom.window.Event('select', { bubbles: true }));
    trigger.click();
    const retiredButton = popup.querySelector('button');
    retiredButton.focus(); retiredButton.click();
    assert.strictEqual(subject.value, '  {{name}}Hello {{name}}  ');
    assert.strictEqual(document.getElementById('email-submit-body').value, template.body.replace(/\r\n/g, '\n'));
    assert.strictEqual(controller.isDirty(), true);
    document.getElementById('settings-discard').click();
    for (let i = 0; i < 10 && controller.isDirty(); i++) await flush();
    assert.strictEqual(subject.value, template.subject);
    retiredButton.click();
    assert.strictEqual(subject.value, template.subject, 'Discard must clear the old insertion target.');
    openCard(); subject.focus();
    subject.setSelectionRange(0, 0);
    subject.dispatchEvent(new dom.window.Event('select', { bubbles: true }));
    trigger.click();
    const panelDepartureButton = popup.querySelector('button');
    panelDepartureButton.focus();
    controller.activatePanel('workflow');
    controller.activatePanel('templates');
    panelDepartureButton.click();
    assert.strictEqual(subject.value, template.subject, 'Panel departure invalidates the previous target.');
    subject.focus();
    subject.dispatchEvent(new dom.window.Event('select', { bubbles: true }));
    trigger.click();
    const suspendedButton = popup.querySelector('button');
    suspendedButton.focus();
    controller.suspend();
    await controller.activate('templates');
    suspendedButton.click();
    assert.strictEqual(subject.value, template.subject, 'Suspending Settings invalidates the previous target.');
    assert.strictEqual(controller.isDirty(), false, 'Browsing guidance never creates a settings draft.');

    document.getElementById('add-email-template').click();
    const invalid = document.querySelector('#email-templates-editor [data-template-id=""]');
    assert.equal(invalid.querySelector('[data-template-toggle]').getAttribute('aria-expanded'), 'true');
    assert.equal(document.activeElement, invalid.querySelector('.template-display-name'));
    invalid.querySelector('[data-template-toggle]').click();
    controller.activatePanel('workflow');
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    assert.equal(saved.length, 0, 'An invalid proposed template is rejected before a request.');
    assert.equal(document.getElementById('settings-templates').hidden, false);
    assert.equal(document.activeElement, invalid.querySelector('.template-subject'));
    assert.equal(invalid.querySelector('.template-subject').getAttribute('aria-invalid'), 'true');
    assert.match(invalid.querySelector('[role="alert"]').textContent, /Subject is required/);
    const settingsMessage = document.getElementById('settings-message');
    assert.match(settingsMessage.textContent, /Subject is required/);
    assert.match(appStatus.textContent, /Subject is required/);
    invalid.querySelector('.template-body').value = 'Complete body';
    invalid.querySelector('.template-body').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.match(settingsMessage.textContent, /Subject is required/, 'Editing another field does not clear the invalid Subject notice.');
    const invalidSubject = invalid.querySelector('.template-subject');
    invalidSubject.value = '   ';
    invalidSubject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(invalidSubject.getAttribute('aria-invalid'), 'true');
    assert.match(settingsMessage.textContent, /Subject is required/);
    assert.equal(invalid.querySelector('[role="alert"]').textContent, settingsMessage.textContent);
    assert.equal(appStatus.textContent, settingsMessage.textContent);
    document.getElementById('add-email-template').click();
    const otherInvalid = [...document.querySelectorAll('#email-templates-editor [data-template-id=""]')].at(-1);
    const otherSubject = otherInvalid.querySelector('.template-subject');
    otherSubject.required = true;
    otherSubject.checkValidity();
    otherSubject.required = false;
    const otherError = otherInvalid.querySelector('[role="alert"]').textContent;
    assert.ok(otherError);
    invalidSubject.value = 'Draft {{title}}';
    invalidSubject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(invalidSubject.hasAttribute('aria-invalid'), false);
    assert.strictEqual(invalid.querySelector('[role="alert"]').textContent, '');
    assert.strictEqual(settingsMessage.textContent, '', 'Correcting Subject clears its matching Settings notice.');
    assert.strictEqual(appStatus.textContent, '', 'Correcting Subject clears its matching shell notice.');
    assert.strictEqual(otherSubject.getAttribute('aria-invalid'), 'true');
    assert.strictEqual(otherInvalid.querySelector('[role="alert"]').textContent, otherError,
      'Correcting one card preserves another card’s untouched local error.');
    otherSubject.setCustomValidity('Use a different subject.');
    otherSubject.reportValidity();
    otherSubject.value = 'Nonblank';
    otherSubject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(otherSubject.getAttribute('aria-invalid'), 'true');
    assert.equal(otherInvalid.querySelector('[role="alert"]').textContent, 'Use a different subject.');
    otherSubject.setCustomValidity('');
    otherSubject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(otherSubject.hasAttribute('aria-invalid'), false);

    invalidSubject.value = '';
    invalidSubject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    assert.match(settingsMessage.textContent, /Subject is required/);
    organizationResponse = { code: 'ok', data: [] };
    assert.strictEqual(await controller.load({ silent: true }), false);
    const newerSettingsNotice = settingsMessage.textContent;
    const newerAppNotice = appStatus.textContent;
    assert.ok(newerSettingsNotice);
    assert.doesNotMatch(newerSettingsNotice, /Subject is required/);
    invalidSubject.value = 'Corrected after a newer error';
    invalidSubject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(settingsMessage.textContent, newerSettingsNotice, 'An older field error cannot erase a newer Settings failure.');
    assert.strictEqual(appStatus.textContent, newerAppNotice, 'An older field error cannot erase newer shell feedback.');
    organizationResponse = { code: 'ok', data: organizations };
    document.getElementById('settings-discard').click();
    for (let i = 0; i < 15 && controller.isDirty(); i++) await flush();
    assert.equal(document.querySelector('#email-templates-editor [data-template-id=""]'), null);
    assert.equal(controller.isDirty(), false, 'Discarding the invalid unsaved row restores the accepted form.');
    document.getElementById('add-email-template').click();
    const firstDraft = document.querySelector('#email-templates-editor [data-template-id=""]');
    document.getElementById('add-email-template').click();
    const secondDraft = firstDraft.nextElementSibling;
    secondDraft.dataset.templateKey = firstDraft.dataset.templateKey;
    document.getElementById('settings-save').click();
    assert.match(settingsMessage.textContent, /already used/);
    firstDraft.querySelector('[aria-label="Delete"]').click();
    assert.equal(secondDraft.querySelector('.template-display-name').hasAttribute('aria-invalid'), false);
    assert.equal(settingsMessage.textContent, '', 'A deleted draft no longer occupies its template key.');
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    assert.match(settingsMessage.textContent, /Subject is required/);
    assert.strictEqual(controller.discardDraft(), true);
    assert.strictEqual(settingsMessage.textContent, '', 'Accepted population retires a matching validation notice.');
    assert.strictEqual(appStatus.textContent, '');
    assert.strictEqual(saved.length, 0);

    const senderSummary = document.getElementById('email-template-sender');
    assert.match(senderSummary.textContent, /^Saved sender:/);
    const senderShortcut = document.querySelector('#settings-templates [data-settings-target="settings-sender-heading"]');
    senderShortcut.click();
    assert.equal(document.activeElement.id, 'settings-sender-heading');
    const name = document.getElementById('email-from-name');
    name.value = 'Changed sender';
    name.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    controller.activatePanel('templates');
    assert.match(senderSummary.textContent, /^Unsaved sender draft: Changed sender/);
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 15 && saved.length < 1; i++) await flush();
    assert.strictEqual(saved.length, 1,
      `a duplicate submit must not send a second settings mutation (${document.getElementById('settings-message').textContent})`);
    assert.strictEqual(saved[0].email.postmarkToken, undefined);
    assert.equal(Object.hasOwn(saved[0].systemSettings, 'leapBibUrlPattern'), false,
      'An unrelated System save omits a historical pattern that would now be rejected.');
    assert.strictEqual(saved[0].email.clearPostmarkToken, undefined);
    assert.deepStrictEqual(saved[0].templates, []);
    assert.strictEqual(Object.hasOwn(saved[0].systemSettings, 'enabledLibraryOrgIds'), false,
      'An unrelated system settings save must omit participation replacement data.');

    for (let i = 0; i < 15 && document.getElementById('settings-version').value !== 'v2'; i++) await flush();
    clearPostmarkToken.checked = true;
    clearPostmarkToken.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(postmarkTokenInput.placeholder, '', 'Selecting Postmark clear hides the retain-current mask.');
    assert.match(postmarkTokenStatus.textContent, /removal is pending/);
    clearPostmarkToken.checked = false;
    clearPostmarkToken.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(postmarkTokenInput.placeholder, '********', 'Canceling Postmark clear restores the accepted mask.');
    assert.match(postmarkTokenStatus.textContent, /token is stored/);
    assert.strictEqual(controller.isDirty(), false, 'Canceling clear does not leave a stale draft.');
    clearPostmarkToken.checked = true;
    clearPostmarkToken.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 15 && saved.length < 2; i++) await flush();
    assert.strictEqual(saved[1].email.clearPostmarkToken, true);
    assert.strictEqual(saved[1].email.postmarkToken, undefined);
    for (let i = 0; i < 30 && (document.getElementById('settings-version').value !== 'v3' || controller.isDirty() || controller.hasPendingMutation()); i++) await flush();
    assert.strictEqual(document.getElementById('settings-version').value, 'v3');
    assert.strictEqual(postmarkTokenInput.value, '');
    assert.strictEqual(postmarkTokenInput.placeholder, '');
    assert.strictEqual(postmarkTokenStatus.textContent, 'No system Postmark token is stored.');
    assert.strictEqual(clearPostmarkToken.checked, false, 'An accepted clear reloads the missing state and unchecks the draft action.');

    organizationResponse = { code: 'ok', data: [] };
    assert.strictEqual(await controller.load({ silent: true }), false, 'A noncomplete organization catalog must not load as empty.');
    assert.strictEqual(document.getElementById('settings-save').disabled, true);
    staffUrlInput.value = 'https://must-not-save.example.org';
    staffUrlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    assert.strictEqual(saved.length, 2, 'A system settings submission must remain blocked after a failed catalog load.');

    organizationResponse = { code: 'ok', data: organizations.filter(item => item.id !== 3) };
    assert.strictEqual(await controller.load({ silent: true }), false, 'A partial library catalog must not be accepted.');
    assert.strictEqual(document.getElementById('settings-save').disabled, true);

    organizationResponse = { code: 'ok', data: organizations };
    assert.strictEqual(await controller.load({ silent: true }), true, 'A complete organization catalog should restore editing.');
    staffUrlInput.value = 'https://complete-catalog-edit.example.org';
    staffUrlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 15 && saved.length < 3; i++) await flush();
    assert.strictEqual(saved.length, 3);
    assert.strictEqual(saved[2].systemSettings.staffUrl, 'https://complete-catalog-edit.example.org');
    assert.strictEqual(Object.hasOwn(saved[2].systemSettings, 'enabledLibraryOrgIds'), false);
    for (let attempt = 0; attempt < 30 &&
      (document.getElementById('settings-version').value !== 'v4' || controller.isDirty() || controller.hasPendingMutation());
      attempt++) await flush();
    assert.strictEqual(document.getElementById('settings-version').value, 'v4', 'The third save finishes its authoritative reload before the next draft action.');
    assert.strictEqual(controller.isDirty(), false);
    assert.strictEqual(controller.hasPendingMutation(), false);

    controller.activatePanel('start');
    document.querySelector('[data-settings-target="settings-application-url-heading"]').click();
    const form = document.getElementById('settings-form');
    const savedStaffUrl = staffUrlInput.value;
    form.inert = true;
    useCurrentStaffUrl.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(staffUrlInput.value, savedStaffUrl, 'A stale/inert Settings context cannot apply a URL candidate.');
    form.inert = false;
    useCurrentStaffUrl.click();
    assert.strictEqual(staffUrlInput.value, expectedCandidate);
    assert.strictEqual(staffUrlCandidate.textContent,
      'Staff URL draft updated. Save settings to persist it.');
    assert.strictEqual(useCurrentStaffUrl.hidden, true);
    assert.strictEqual(controller.isDirty(), true, 'Applying the candidate follows the normal draft path.');
    assert.strictEqual(document.getElementById('settings-save').disabled, false);
    await flush(); await flush();
    assert.strictEqual(saved.length, 3, 'Applying the candidate does not autosave.');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let attempt = 0; attempt < 30 && saved.length < 4; attempt++) await flush();
    assert.strictEqual(saved.length, 4);
    assert.strictEqual(saved[3].systemSettings.staffUrl, expectedCandidate, 'The normal Settings payload persists the selected URL.');
    for (let attempt = 0; attempt < 30 &&
      (staffUrlInput.value !== expectedCandidate || controller.isDirty() || controller.hasPendingMutation()); attempt++) await flush();
    assert.strictEqual(controller.hasPendingMutation(), false);
    assert.strictEqual(staffUrlInput.value, expectedCandidate, 'The authoritative reload retains the saved URL.');
    assert.strictEqual(controller.isDirty(), false);

    dom.reconfigure({ url: 'https://devasap.clcohio.org:8443/staff/?stage=settings&settingsScope=system#settings-start' });
    assert.strictEqual(await controller.load({ silent: true }), true);
    controller.activatePanel('staff');
    assert.strictEqual(staffUrlCandidate.textContent, 'Staff URL matches the current address.');
    assert.strictEqual(useCurrentStaffUrl.hidden, true);
    useCurrentStaffUrl.click();
    assert.strictEqual(staffUrlInput.value, expectedCandidate);
    assert.strictEqual(staffUrlCandidate.textContent, 'Staff URL matches the current address.');
    assert.strictEqual(controller.isDirty(), false, 'Applying the already-saved candidate does not create a false draft.');
    assert.strictEqual(document.getElementById('settings-save').disabled, true,
      'An already-saved candidate does not request a redundant save.');
    await flush(); await flush();
    assert.strictEqual(saved.length, 4);

    const staffUrlEvents = [];
    for (const eventName of ['input', 'change']) {
      staffUrlInput.addEventListener(eventName, () => staffUrlEvents.push(eventName));
    }
    const manualStaffUrl = 'https://manual-draft.example.org';
    staffUrlInput.value = manualStaffUrl;
    staffUrlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(controller.isDirty(), true);
    const urlEventsBeforeIdentityReplacement = staffUrlEvents.length;
    assert.strictEqual(useCurrentStaffUrl.hidden, false);
    assert.notStrictEqual(staffUrlInput.value, expectedCandidate);
    controller.setStaff({ id: '2', tenantId: 'tenant', role: 'super_admin', organizationId: 1 });
    assert.strictEqual(useCurrentStaffUrl.hidden, false, 'The retained action still has its valid prior candidate before the replacement actor loads settings.');
    assert.notStrictEqual(staffUrlInput.value, expectedCandidate, 'The replacement actor inherits a distinct manual draft in the stale form.');
    useCurrentStaffUrl.click();
    await flush(); await flush();
    assert.strictEqual(staffUrlInput.value, manualStaffUrl, 'A retained action cannot apply its candidate after the actor identity changes.');
    assert.strictEqual(staffUrlEvents.length, urlEventsBeforeIdentityReplacement, 'A stale action emits no input or change event.');
    assert.strictEqual(saved.length, 4, 'A stale action sends no settings POST.');

    dom.reconfigure({ url: 'http://[::1]:5012/staff/?stage=settings#settings-start' });
    assert.strictEqual(await controller.load({ silent: true }), true);
    assert.strictEqual(staffUrlCandidate.textContent, 'Current address candidate: http://[::1]:5012/staff/',
      'The HTTP loopback exception handles URL.hostname IPv6 brackets and retains its port.');
    assert.strictEqual(useCurrentStaffUrl.hidden, false);
    assert.strictEqual(staffUrlInput.value, expectedCandidate, 'Changing the browser address never overwrites the saved setting.');

    dom.reconfigure({ url: 'http://devasap.clcohio.org:5012/staff/?stage=settings#settings-start' });
    assert.strictEqual(await controller.load({ silent: true }), true);
    assert.strictEqual(useCurrentStaffUrl.hidden, true, 'Non-loopback HTTP does not offer a candidate.');
    assert.match(staffUrlCandidate.textContent, /Current address unavailable/);
    dom.reconfigure({ url: 'ftp://devasap.clcohio.org/staff/' });
    assert.strictEqual(await controller.load({ silent: true }), true);
    assert.strictEqual(useCurrentStaffUrl.hidden, true, 'Unsupported schemes do not offer a candidate.');
    assert.strictEqual(staffUrlInput.value, expectedCandidate);

    controller.activatePanel('templates'); openCard();
    subject.value = 'Changed subject only';
    subject.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let attempt = 0; attempt < 30 && saved.length < 5; attempt++) await flush();
    assert.deepStrictEqual(saved[4].templates,
      [{ templateKey: 'suggestion_submitted', subject: 'Changed subject only' }],
      'An intentional subject edit omits the untouched CRLF/whitespace body.');
    for (let attempt = 0; attempt < 30 && controller.hasPendingMutation(); attempt++) await flush();
    additionalTemplates.push(...['A', 'B'].map((key, index) => ({ ...template,
      id: String(9007199254740994n + BigInt(index)), templateKey: `rejection:raw_${key}`,
      displayName: `Raw ${key}`, sortOrder: 50 + index * 10, version: `raw-${key}` })));
    assert.strictEqual(await controller.load({ silent: true }), true);
    const additionalB = [...document.querySelectorAll('#email-templates-editor [data-domain-row]')]
      .find(row => row.dataset.templateKey === 'rejection:raw_B');
    additionalB.querySelector('[data-template-toggle]').click();
    for (const field of additionalB.querySelectorAll('.settings-template-field')) {
      const fieldTrigger = field.querySelector('.template-placeholder-trigger');
      fieldTrigger.click();
      const fieldPopup = document.getElementById(fieldTrigger.getAttribute('aria-controls'));
      assert.strictEqual(fieldPopup.querySelector('details, summary, dl'), null);
      assert.doesNotMatch(fieldPopup.textContent, /What (each placeholder|this) means/);
      assert.deepStrictEqual([...fieldPopup.querySelectorAll('[data-placeholder-key]')]
        .map(button => button.dataset.placeholderKey), ['name', 'title']);
      const button = fieldPopup.querySelector('[data-placeholder-key="title"]');
      assert.strictEqual(button.getAttribute('aria-label'), 'Insert Requested title — {{title}}');
      assert.strictEqual(button.querySelector('span').textContent, 'Requested title');
      assert.strictEqual(button.querySelector('code').textContent, '{{title}}');
      const description = document.getElementById(button.getAttribute('aria-describedby'));
      assert.strictEqual(button.contains(description), true);
      assert.strictEqual(description.textContent, 'Requested title. Example: Example title');
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    assert.strictEqual(controller.isDirty(), false, 'Reading Additional template placeholders leaves Settings clean.');
    additionalB.querySelector('[aria-label="Move up"]').click();
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let attempt = 0; attempt < 30 && saved.length < 6; attempt++) await flush();
    assert.deepStrictEqual(saved[5].templates, [{ templateKey: 'rejection:raw_B', sortOrder: 49 }],
      'System ordering omits every untouched sibling and raw text field.');
    for (let attempt = 0; attempt < 30 && controller.hasPendingMutation(); attempt++) await flush();
    assert.deepStrictEqual([...document.querySelectorAll('#email-templates-editor [data-domain-row]')].map(row => row.dataset.templateKey),
      ['rejection:raw_B', 'rejection:raw_A'], 'The saved rank reconstructs the order on accepted GET population.');
    assert.deepStrictEqual(additionalTemplates.map(item => item.body), [template.body, template.body]);

    for (const duplicateKey of ['REJECTION:RAW_A', 'suggestion_submitted', '']) {
      const acceptedSender = fromName;
      const acceptedTemplates = JSON.stringify(additionalTemplates);
      document.getElementById('add-email-template').click();
      const duplicate = document.querySelector('#email-templates-editor [data-template-id=""]');
      const key = duplicate.querySelector('.template-display-name');
      duplicate.dataset.templateKey = duplicateKey;
      key.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      duplicate.querySelector('.template-subject').value = 'Duplicate subject';
      duplicate.querySelector('.template-body').value = 'Duplicate body';
      const senderDraft = document.getElementById('email-from-name');
      senderDraft.value = 'Must not save duplicate sender';
      senderDraft.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      duplicate.querySelector('[data-template-toggle]').click();
      controller.activatePanel('workflow');
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await flush();
      assert.strictEqual(saved.length, 6, 'A duplicate new key must never upsert an existing source or save a sibling sender draft.');
      assert.strictEqual(document.getElementById('settings-templates').hidden, false);
      assert.strictEqual(document.activeElement, key);
      assert.strictEqual(key.getAttribute('aria-invalid'), 'true');
      const issue = duplicateKey ? /already used/ : /identity is unavailable/;
      assert.match(duplicate.querySelector('[role="alert"]').textContent, issue);
      key.value = 'Renaming does not change the hidden identity';
      key.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.strictEqual(key.getAttribute('aria-invalid'), 'true');
      assert.match(settingsMessage.textContent, issue);
      assert.strictEqual(fromName, acceptedSender);
      assert.strictEqual(JSON.stringify(additionalTemplates), acceptedTemplates);
      assert.strictEqual(senderDraft.value, 'Must not save duplicate sender', 'Validation preserves the unsaved sibling draft.');
      assert.match(senderSummary.textContent, /^Unsaved sender draft: Must not save duplicate sender/);
      duplicate.dataset.templateKey = `${duplicateKey}_corrected`;
      key.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      assert.strictEqual(key.hasAttribute('aria-invalid'), false);
      assert.strictEqual(duplicate.querySelector('[role="alert"]').textContent, '');
      assert.strictEqual(settingsMessage.textContent, '', 'Correcting the duplicate key clears its matching Settings notice.');
      assert.strictEqual(appStatus.textContent, '', 'Correcting the duplicate key clears its matching shell notice.');
      document.getElementById('settings-discard').click();
      for (let attempt = 0; attempt < 30 && controller.isDirty(); attempt++) await flush();
      assert.strictEqual(controller.isDirty(), false);
    }

    controller.activatePanel('templates');
    const staffCard = document.querySelector('[data-template-key="staff_title_assignment"]');
    assert.equal(document.querySelector('[data-template-key="staff_weekly_summary"] .settings-template-event').textContent,
      staffTemplateDefinitions.find(item => item.templateKey === 'staff_weekly_summary').whenSent);
    const preview = async card => {
      for (let i = 0; i < 100 && !card.querySelector('.settings-template-delivered-text'); i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return card.querySelector('.settings-template-delivered-text');
    };
    const weekly = document.querySelector('[data-template-key="staff_weekly_summary"]');
    weekly.querySelector('[data-template-toggle]').click();
    assert.match((await preview(weekly)).textContent,
      /Mine: 1\/0\. Unassigned: 0\/1\. Ages: 12\/0$/);
    const staffBody = document.getElementById('email-staff-title-assignment-body');
    const staffToggle = staffCard.querySelector('[data-template-toggle]');
    staffToggle.click();
    const staffPreview = await preview(staffCard);
    assert.match(staffPreview.textContent, /Casey Staff/);
    assert.match(staffPreview.textContent, /Morgan Staff/);
    assert.match(staffPreview.textContent, /https:\/\/staff\.example\.org\/staff\//);
    assert.match(staffCard.querySelector('.settings-template-preview-note').textContent, /Missing optional values are empty/);

    const staffBodyTrigger = staffBody.closest('.settings-template-field').querySelector('.template-placeholder-trigger');
    staffBodyTrigger.click();
    const staffPicker = document.getElementById(staffBodyTrigger.getAttribute('aria-controls'));
    const offeredStaffKeys = [...staffPicker.querySelectorAll('[data-placeholder-key]')]
      .map(button => button.dataset.placeholderKey);
    assert.deepStrictEqual(offeredStaffKeys,
      staffTemplateDefinitions.find(item => item.templateKey === 'staff_title_assignment').placeholders.map(item => item.key));
    assert.strictEqual(offeredStaffKeys.includes('name'), false);
    assert.strictEqual(offeredStaffKeys.includes('barcode'), false);
    assert.strictEqual(offeredStaffKeys.includes('taskId'), false);
    assert.equal(staffPicker.querySelector('[data-placeholder-key="researchLinks"] small').textContent,
      'Available searches.', 'No example suffix when the scope has no usable providers.');
    staffBody.focus();
    staffBody.setSelectionRange(0, 0);
    staffBodyTrigger.click();
    const actorPlaceholder = staffPicker.querySelector('[data-placeholder-key="actorName"]');
    actorPlaceholder.focus();
    actorPlaceholder.click();
    assert.ok(staffBody.value.startsWith('{{actorName}}'), 'Staff editors insert only placeholders applicable to this message.');
    assert.strictEqual(controller.isDirty(), true);
    document.getElementById('settings-discard').click();
    for (let attempt = 0; attempt < 20 && controller.isDirty(); attempt++) await flush();
    assert.strictEqual(staffBody.value, staffTemplates[0].body, 'Discard restores the accepted staff body.');
    assert.strictEqual(controller.isDirty(), false);

    staffBody.value = 'Invalid patron token {{name}}';
    staffBody.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    assert.strictEqual(saved.length, 6, 'Unknown staff placeholders are rejected before the API request.');
    assert.strictEqual(staffBody.getAttribute('aria-invalid'), 'true');
    assert.match(staffCard.querySelector('[role="alert"]').textContent, /unsupported placeholder \{\{name\}\}/);
    staffBody.value = 'Hello {{recipientName}}';
    staffBody.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    document.getElementById('settings-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let attempt = 0; attempt < 30 && saved.length < 7; attempt++) await flush();
    assert.deepStrictEqual(saved[6].templates,
      [{ templateKey: 'staff_title_assignment', body: 'Hello {{recipientName}}' }]);
    for (let attempt = 0; attempt < 30 && controller.hasPendingMutation(); attempt++) await flush();
    assert.strictEqual(staffBody.value, 'Hello {{recipientName}}');
    assert.strictEqual(controller.isDirty(), false);

    const toms = document.getElementById('excluded-promotion-toms');
    const search = document.getElementById('promotion-toms-search');
    const count = document.getElementById('promotion-toms-count');
    const list = document.getElementById('promotion-tom-options');
    const chips = document.getElementById('promotion-toms-chips');
    const selectedToms = () => [...chips.children].map(chip => chip.dataset.tomCode);
    const filterToms = value => {
      search.value = value;
      search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    const key = value => search.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
    controller.activatePanel('workflow');
    excludedPromotionToms.push('dvd');
    systemLinks.leapBibUrlPattern = 'legacy invalid pattern';
    await controller.load();
    assert.equal(list.hidden, true);
    assert.deepEqual(selectedToms(), ['aeb', 'dvd', 'ebk']);
    assert.match(chips.querySelector('[data-tom-code="dvd"]').textContent, /description unavailable/);
    filterToms('EBOOK');
    assert.equal(list.children.length, 1);
    assert.equal(list.firstElementChild.getAttribute('aria-selected'), 'true');
    assert.match(count.textContent, /3 selected/);
    assert.deepEqual(selectedToms(), ['aeb', 'dvd', 'ebk']);
    assert.equal(controller.isDirty(), false);
    filterToms('');
    assert.equal(list.children.length, 4);
    const staleOption = list.querySelector('[data-tom-code="bks"]');
    controller.activatePanel('smtp');
    assert.equal(list.hidden, true);
    controller.activatePanel('workflow');
    staleOption.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(controller.isDirty(), false);
    filterToms('BKS');
    assert.equal(list.children.length, 1);
    Object.defineProperty(list, 'clientHeight', { value: 240 });
    Object.defineProperty(list, 'clientWidth', { value: 240 });
    list.firstElementChild.getBoundingClientRect = () => ({ left: 0, right: 240, top: 0, bottom: 40 });
    key('ArrowDown');
    assert.equal(key('Enter'), false, 'Enter selects from the list without submitting the form.');
    assert.deepEqual(selectedToms(), ['aeb', 'bks', 'dvd', 'ebk']);
    key('Escape');
    assert.equal(list.hidden, true);
    chips.querySelector('[data-tom-code="aeb"] button').click();
    assert.equal(document.activeElement, chips.querySelector('[data-tom-code="bks"] button'));
    for (const selection of [['bks', 'dvd', 'ebk'], []]) {
      if (!selection.length) while (chips.firstElementChild) chips.firstElementChild.querySelector('button').click();
      assert.equal(controller.isDirty(), true);
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let attempt = 0; attempt < 30 && (controller.hasPendingMutation() || controller.isDirty()); attempt++) await flush();
      assert.deepEqual(saved.at(-1).workflow.excludedPromotionToms, selection);
      assert.deepEqual(selectedToms(), selection);
    }
    tomsUnavailable = true;
    excludedPromotionToms = ['dvd'];
    await controller.load();
    assert.equal(toms.disabled, true);
    assert.deepEqual(selectedToms(), ['dvd']);
    assert.equal(chips.querySelector('button').disabled, true);
    assert.match(document.getElementById('promotion-toms-status').textContent, /unavailable/);
    const relocated = [
      ['polaris', 'leap-bib-url-pattern', 'leapBibUrlPattern', 'https://leap.example.org/bibs/{{bibid}}\uFEFF'],
      ['polaris', 'leap-patron-url-pattern', 'leapPatronUrlPattern', 'https://leap.example.org/patrons/{{patron-id}}'],
      ['patron', 'patron-embed-allowed-origins', 'patronEmbedAllowedOrigins', ['https://library.example.org', 'https://*.example.org']],
      ['patron', 'ui-system-not-enabled-msg', 'systemNotEnabledMessage', '{{library}} is inactive.'],
      ['patron', 'ui-misconfigured-msg', 'misconfiguredMessage', 'Contact {{library}} for assistance.']
    ];
    for (const [panel, id, , value] of relocated) {
      controller.activatePanel(panel);
      const control = document.getElementById(id);
      assert.equal(control.closest('[data-settings-panel-content]').dataset.settingsPanelContent, panel);
      control.value = [value].flat().join('\n');
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    }
    assert.equal(controller.isDirty(), true);
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let attempt = 0; attempt < 30 && (controller.hasPendingMutation() || controller.isDirty()); attempt++) await flush();
    const payload = saved.at(-1).systemSettings;
    for (const [, id, key, value] of relocated) {
      assert.deepStrictEqual(payload[key], value);
      assert.equal(document.getElementById(id).value, [value].flat().join('\n'));
    }
    assert.equal(controller.isDirty(), false);
    dom.window.close();
    console.log('Patron and staff template placeholder separation, preview, discard, validation and save, plus System token and Staff URL editing passed');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
