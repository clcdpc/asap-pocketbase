const assert = require('node:assert/strict');
const { fixture, organizationCatalog } = require('./helpers/staff-controller.cjs');

fixture(async ({ load, get }) => {
  const library = { id: 2, name: 'Library', active: true };
  const empty = { exists: false, values: [] };
  const fields = { workflow: {}, patron: {}, email: {}, publicationOptions: empty,
    commonCreators: empty, allowedPatronCodeIds: empty, providers: [], formats: [] };
  const templateKey = 'staff_weekly_summary';
  const source = { id: '17', organizationId: '1', templateKey, isCustom: false, enabled: true,
    subject: 'Summary {{submissionCount}}', body: '  {{submissionItems}}\r\n  ', version: 'source' };
  const override = { ...source, id: '18', sourceTemplateId: '17', organizationId: '2',
    subject: 'Library subject', body: 'Library body', version: 'override' };
  const settings = () => ({
    orgId: '2', version: 'v1', organization: library, autoClaimStaff: [],
    customizations: { sectionsByLibrary: { 2: ['templates'] }, selectedGroups: ['templates'], selectedTemplateIds: ['18'] },
    stored: { systemSettings: { enabledLibraryOrgIds: [2], libraryOrgIds: [2] }, polaris: {},
      configuredSystem: { ...fields, templates: [source] }, libraryOverride: { ...fields, templates: [override] },
      templates: [source, override], providers: [], formats: [], customFields: [], formatRules: [], autoClaimRules: [], origins: [] },
    effective: { formats: [], customFields: [], externalSearchProviders: [] },
    staffTemplateDefinitions: [{ templateKey, displayName: 'Weekly action summary', placeholders: [
      { key: 'submissionCount', example: '0' }, { key: 'submissionItems', example: '' }
    ] }]
  });
  const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
  const writes = [];
  let requests = 0;
  const previews = [];
  let read = () => response(structuredClone(settings()));
  global.fetch = async (url, options = {}) => {
    if (url === '/api/asap/staff/settings/email-preview' && options.method === 'POST') {
      const draft = JSON.parse(options.body);
      previews.push(draft);
      // Literal-only inputs below exercise native control normalization before HTTP.
      const subject = draft.subject.replace(/\r\n|\r|\n|\u0085/g, ' ').replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
      const bodyText = draft.body.replace(/\r\n|\r|\u0085/g, '\n');
      return response({ subject, bodyText, bodyHtml: bodyText.replaceAll('\n', '<br>').replaceAll('\uFEFF', '&#xFEFF;') });
    }
    requests++;
    if (url.endsWith('/session')) return response({ authenticated: true, antiforgeryToken: 'token' });
    if (url.includes('/settings?orgId=2') || url.includes('/settings?orgId=system')) return read();
    if (url.endsWith('/organizations')) return response({ data: organizationCatalog([library]) });
    if (url.includes('/polaris/')) return response({ data: [] });
    if (url.endsWith('/settings') && options.method === 'POST') {
      writes.push(JSON.parse(options.body));
      return response({ code: 'settings_invalid' }, 400);
    }
    throw new Error('Unexpected request ' + url);
  };
  const { announce } = (await load('shell')).createStaffShell({ root: document });
  const controller = (await load('settings')).createSettingsController({
    root: get('#settings-view'), tab: get('#settings-view-tab'), announce
  });
  controller.bind();
  controller.setStaff({ id: '20', tenantId: 'tenant', objectId: 'actor', role: 'admin', organizationId: 2 });
  await controller.activate('templates');
  assert.equal(controller.isReady(), true, get('#settings-message').textContent);
  const card = get('[data-template-key="staff_weekly_summary"]');
  const body = get('#email-staff-weekly-summary-body');
  const subject = get('#email-staff-weekly-summary-subject');
  const help = card.querySelector('.field-help[id]');
  const error = card.querySelector('.settings-template-error');
  const footer = get('.settings-save-bar');
  const message = get('#settings-message'), status = get('#app-status');
  const edit = (field, value) => {
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const save = () => get('#settings-save').click();
  const reset = role => card.querySelector('[data-template-status="' + role + '"] .settings-use-system').click();
  const invalid = (field, pattern) => {
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    assert.equal(field.getAttribute('aria-describedby'), help.id + ' ' + error.id);
    assert.match(error.textContent, pattern);
  };
  const corrected = field => {
    assert.equal(field.hasAttribute('aria-invalid'), false);
    assert.equal(field.getAttribute('aria-describedby'), help.id);
    assert.equal(error.textContent, '');
  };
  for (const field of [subject, body]) field.setAttribute('aria-describedby', help.id);
  assert.equal(footer.hidden, true);
  const validationState = field => ({
    invalid: field.getAttribute('aria-invalid'),
    description: field.getAttribute('aria-describedby'),
    inline: error.textContent,
    notice: message.textContent,
    status: status.textContent,
    posts: writes.length
  });
  const expectedCorrection = key => {
    const notice = 'Weekly action summary: unsupported placeholder {{' + key + '}}.';
    return { invalid: 'true', description: help.id + ' ' + error.id,
      inline: notice, notice, status: notice, posts: 0 };
  };
  const attempts = [];
  for (const field of [body, subject]) {
    const original = field.value;
    edit(field, '{{naïve}}');
    save();
    await new Promise(resolve => setImmediate(resolve));
    const direct = validationState(field);
    edit(field, '{{wrong}}');
    save();
    const ascii = validationState(field);
    edit(field, '{{naïve}}');
    const replacement = validationState(field);
    save();
    await new Promise(resolve => setImmediate(resolve));
    attempts.push({ field: field.id, direct, ascii, replacement, retry: validationState(field) });
    edit(field, original);
  }
  assert.deepEqual(attempts, [body, subject].map(field => ({
    field: field.id, direct: expectedCorrection('naïve'), ascii: expectedCorrection('wrong'),
    replacement: expectedCorrection('naïve'), retry: expectedCorrection('naïve')
  })));
  for (const field of [body, subject]) {
    const original = field.value;
    edit(field, '{{naïve}}');
    save();
    invalid(field, /{{naïve}}/);
    edit(field, 'Résumé — 東京 {{submissionCount}} {{submissionItems}}');
    corrected(field);
    assert.equal(message.textContent, '');
    assert.equal(status.textContent, '');
    assert.deepEqual(writes, []);
    edit(field, original);
  }

  // Expectations characterize the .NET staff catalog independently of the browser matcher.
  const examples = [
    ['{{submissionCount}}', null],
    ['{{wrong}}', 'wrong'],
    ['{{SubmissionCount}}', 'SubmissionCount'],
    ['{{naïve}}', 'naïve'],
    ['{{nai\u0308ve}}', 'nai\u0308ve'],
    ['{{東京}}', '東京'],
    ['{{_1}}', '_1'],
    ['{{١}}', '١'],
    ['{{ǅʰ‿}}', 'ǅʰ‿'],
    ['{{\u0308}}', '\u0308'],
    ['{{x-y}} {{ x }} {{x.y}} {{}}', null],
    ['{{का}} {{Ⅳ}} {{²}} {{x\u200Cy\u200D}}', null],
    ['{{𐐀}} {{x𐐀y}} {{𝟘}} {{\uD801}}', null],
    ['{{\u088F}} {{\u1ACF}}', null],
    ['Bonjour, café 東京 👋 {{submissionCount}} {{submissionItems}}', null],
    ['{{x-y}}{{submissionCount}}{{naïve}}{{wrong}}', 'naïve'],
    ['{wrong} {{wrong} wrong}} {{', null],
    ['{{{wrong}}}', 'wrong']
  ];
  for (const [content, unsupported] of examples) {
    edit(body, '{{wrong}}');
    save();
    invalid(body, /{{wrong}}/);
    edit(body, content);
    if (unsupported) {
      assert.deepEqual(validationState(body), expectedCorrection(unsupported), content);
    } else {
      corrected(body);
      assert.equal(message.textContent, '', content);
      assert.equal(status.textContent, '', content);
    }
    assert.deepEqual(writes, [], content);
  }
  edit(body, override.body);

  edit(body, '{{name}}');
  save();
  invalid(body, /unsupported placeholder {{name}}/);
  edit(body, '{{naïve}}');
  invalid(body, /unsupported placeholder {{naïve}}/);
  edit(subject, 'Other draft');
  invalid(body, /{{naïve}}/);
  assert.equal(message.textContent, error.textContent);
  assert.equal(status.textContent, error.textContent);
  reset('body');
  assert.equal(body.value, '  {{submissionItems}}\n  ');
  corrected(body);
  assert.equal(subject.value, 'Other draft');
  assert.match(message.textContent, /pending.*Save settings/);
  assert.equal(status.textContent, message.textContent);
  assert.equal(footer.hidden, false);
  assert.equal(get('#settings-save').disabled, false);
  assert.deepEqual(writes, []);

  edit(subject, ' ');
  save();
  invalid(subject, /Subject is required/);
  edit(subject, '{{bad}}');
  invalid(subject, /unsupported placeholder {{bad}}/);
  assert.equal(message.textContent, error.textContent);
  assert.equal(status.textContent, error.textContent);
  announce('New shell feedback');
  edit(subject, '{{another}}');
  invalid(subject, /{{another}}/);
  assert.equal(message.textContent, error.textContent);
  assert.equal(status.textContent, 'New shell feedback');
  edit(subject, source.subject);
  corrected(subject);
  assert.equal(message.textContent, '');
  assert.equal(status.textContent, 'New shell feedback');
  assert.deepEqual(writes, []);
  save();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].templates, [{ templateKey, sourceTemplateId: '17', subject: source.subject, body: null }]);

  // An invalid System value must still be checked even though the sparse reset sends null.
  source.body = '{{unknown}}';
  assert.equal(await controller.load(), true);
  assert.equal(footer.hidden, true);
  edit(body, '');
  save();
  invalid(body, /Body is required/);
  reset('body');
  invalid(body, /unsupported placeholder {{unknown}}/);
  assert.match(message.textContent, /pending.*Save settings/);
  save();
  invalid(body, /{{unknown}}/);
  assert.equal(message.textContent, error.textContent);
  assert.equal(writes.length, 1);

  const delayed = Promise.withResolvers();
  read = () => delayed.promise;
  const canceled = controller.load({ action: 'reload' });
  invalid(body, /{{unknown}}/);
  get('#settings-cancel-loading').click();
  edit(body, '{{retenu‿é}}');
  delayed.resolve(response(settings()));
  assert.equal(await canceled, false);
  invalid(body, /{{retenu‿é}}/);
  assert.match(message.textContent, /canceled/);
  read = () => response({}, 503);
  assert.equal(await controller.load({ action: 'reload' }), false);
  invalid(body, /{{retenu‿é}}/);
  const failure = message.textContent, recovery = get('#settings-save-detail').textContent;
  assert.match(recovery, /Try Reload again/);
  edit(body, 'Corrected');
  corrected(body);
  assert.ok(failure);
  assert.equal(message.textContent, failure);
  assert.equal(status.textContent, failure);
  assert.equal(get('#settings-save-detail').textContent, recovery);

  edit(body, ' ');
  save();
  invalid(body, /Body is required/);
  read = () => response(settings());
  assert.equal(await controller.load({ action: 'reload' }), true);
  assert.equal(body.value, 'Library body');
  corrected(body);
  assert.equal(footer.hidden, true);
  assert.equal(message.textContent, '');
  assert.equal(status.textContent, '');
  assert.equal(writes.length, 1);

  const saveTemplate = async (...expected) => {
    const before = writes.length;
    save();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes.length, before + 1, error.textContent || message.textContent);
    assert.deepEqual(writes.at(-1).templates, expected);
  };
  const lineage = { templateKey, sourceTemplateId: '17' };
  const draft = 'Résumé {{submissionCount}} {{x-y}}';
  read = () => response(structuredClone(settings()));
  source.body = 'First\r\n{{submissionItems}}';
  assert.equal(await controller.load(), true);
  const feedback = () => [message.textContent, status.textContent];
  const ownership = role => card.querySelector('[data-template-status="' + role + '"] .settings-inheritance-status').textContent;
  const beforeEdits = requests;
  for (const [role, field] of [['subject', subject], ['body', body]]) {
    reset(role);
    const pending = message.textContent;
    assert.match(pending, new RegExp(role + ': using the System value is pending'));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    assert.deepEqual(feedback(), [pending, pending], 'A change event without an edit keeps the reset.');
    edit(field, draft);
    assert.deepEqual(feedback(), ['', ''], role);
    assert.match(ownership(role), /Library setting.*Unsaved/);
    assert.equal(controller.discardDraft(), true);
    assert.equal(field.value, override[role]);
    assert.deepEqual(feedback(), ['', '']);
  }
  reset('body');
  edit(subject, draft);
  assert.match(message.textContent, /body: using the System value is pending/);
  assert.equal(status.textContent, message.textContent);
  assert.equal(controller.discardDraft(), true);
  assert.deepEqual(feedback(), ['', '']);
  assert.equal(body.value, override.body);
  assert.equal(controller.isDirty(), false);

  // The chooser can describe Subject in the live region while the notice belongs to Body.
  reset('subject');
  reset('body');
  const bodyNotice = message.textContent;
  get('#settings-reset-trigger').click();
  get('#settings-reset-individual').click();
  get('[data-reset-choice="template:staff_weekly_summary:subject"]').click();
  assert.match(status.textContent, /Subject.*reset is already pending/);
  edit(subject, 'Temporary');
  assert.deepEqual(feedback(), [bodyNotice, '']);
  edit(subject, source.subject);
  assert.match(ownership('subject'), /Library setting.*Matches system.*Unsaved/);
  assert.match(ownership('body'), /Using system value.*Unsaved/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, beforeEdits, 'Editing and staging resets must not issue requests.');
  await saveTemplate({ ...lineage, subject: source.subject, body: null });

  assert.equal(controller.discardDraft(), true);
  reset('body');
  announce('New shell feedback');
  edit(body, draft);
  assert.deepEqual(feedback(), ['', 'New shell feedback']);
  reset('subject');
  edit(body, '{{wrong}}');
  save();
  invalid(body, /{{wrong}}/);
  edit(subject, draft);
  invalid(body, /{{wrong}}/);
  assert.deepEqual(feedback(), [error.textContent, error.textContent]);
  assert.equal(controller.discardDraft(), true);
  reset('subject');
  reset('body');
  edit(body, draft);
  assert.deepEqual(feedback(), ['', '']);
  assert.match(ownership('subject'), /Using system value.*Unsaved/);
  await saveTemplate({ ...lineage, subject: null, body: draft });

  const scalarData = settings();
  scalarData.stored.configuredSystem.patron = { pageTitle: 'System', barcodeLabel: 'Barcode' };
  scalarData.stored.libraryOverride.patron = { pageTitle: 'Local', barcodeLabel: 'Local barcode' };
  read = () => response(structuredClone(scalarData));
  assert.equal(await controller.load(), true);
  const title = get('#patron-page-title'), barcode = get('#patron-barcode-label');
  const resetScalar = key => get('[data-setting-key="' + key + '"] .settings-use-system').click();
  const priorWrites = writes.length;
  edit(title, '');
  assert.ok(get('[data-setting-key="pageTitle"] .settings-use-system'),
    'Clearing an override still allows previewing the inherited title before Save.');
  resetScalar('pageTitle');
  const pendingTitle = message.textContent;
  assert.match(pendingTitle, /Page title: using the System value is pending/);
  get('#settings-reset-trigger').click();
  get('#settings-reset-individual').click();
  get('[data-reset-choice="patron.pageTitle"]').click();
  const pendingReveal = status.textContent;
  assert.match(pendingReveal, /Page title.*reset is already pending/);
  for (const blank of ['', '  ', '\u0085', '\uFEFF']) {
    edit(title, blank);
    assert.deepEqual(feedback(), [pendingTitle, pendingReveal]);
    assert.match(get('[data-setting-key="pageTitle"] .settings-inheritance-status').textContent, /Using system value.*Unsaved/);
  }
  edit(title, 'Fresh library title');
  assert.deepEqual(feedback(), ['', '']);
  resetScalar('pageTitle');
  edit(title, 'System');
  title.dispatchEvent(new Event('change', { bubbles: true }));
  edit(barcode, 'Sibling');
  assert.deepEqual(feedback(), [pendingTitle, pendingTitle]);
  resetScalar('barcodeLabel');
  const pendingBarcode = message.textContent;
  get('#settings-reset-trigger').click();
  get('#settings-reset-individual').click();
  get('[data-reset-choice="patron.pageTitle"]').click();
  assert.match(status.textContent, /Page title.*reset is already pending/);
  edit(title, 'Fresh library title');
  assert.deepEqual(feedback(), [pendingBarcode, '']);
  edit(title, 'System');
  announce('New shell feedback');
  edit(barcode, 'Fresh label');
  assert.deepEqual(feedback(), ['', 'New shell feedback']);
  assert.equal(controller.discardDraft(), true);
  assert.equal(title.value, 'Local');
  assert.equal(controller.isDirty(), false);
  resetScalar('pageTitle');
  edit(body, '{{wrong}}');
  save();
  invalid(body, /{{wrong}}/);
  edit(title, 'New title');
  invalid(body, /{{wrong}}/);
  assert.deepEqual(feedback(), [error.textContent, error.textContent]);
  assert.equal(writes.length, priorWrites);
  assert.equal(controller.discardDraft(), true);

  // Two additional templates share the same name and their source IDs coincide as JS numbers.
  const named = settings();
  const first = { templateKey: 'rejection:first', sourceTemplateId: '9007199254740992' };
  const second = { templateKey: 'rejection:second', sourceTemplateId: '9007199254740993' };
  for (const [index, identity] of [first, second].entries()) {
    const system = { ...source, id: identity.sourceTemplateId, templateKey: identity.templateKey, sourceTemplateId: null,
      displayName: 'Rejection', subject: 'System subject', body: 'System body', sortOrder: index };
    const local = { ...override, ...identity, id: String(30 + index), displayName: 'Library rejection', enabled: false, sortOrder: 0 };
    named.stored.configuredSystem.templates.push(system);
    named.stored.libraryOverride.templates.push(local);
    named.stored.templates.push(system, local);
    named.customizations.selectedTemplateIds.push(local.id);
  }
  read = () => response(structuredClone(named));
  assert.equal(await controller.load(), true);
  const additional = (selector, identity = first) => get(`[data-template-source-id="${identity.sourceTemplateId}"] ${selector}`);
  const resetAdditional = (role, identity) => {
    const target = role ? `[data-template-status="${role}"]` : '[data-template-item-status]';
    additional(target + ' .settings-use-system', identity).click();
    assert.match(message.textContent, /using the System value is pending/);
    assert.equal(status.textContent, message.textContent);
  };
  const revealAdditional = role => {
    get('#settings-reset-trigger').click();
    get('#settings-reset-individual').click();
    get(`[data-reset-choice="template:${first.sourceTemplateId}${role ? ':' + role : ''}"]`).click();
    assert.match(status.textContent, /reset is already pending/);
    return status.textContent;
  };
  const beforeNamedEdits = requests;
  for (const [role, selector, value] of [['subject', '.template-subject', 'New subject'], ['body', '.template-body', 'New body'],
    ['displayName', '.template-display-name', 'New name'], ['enabled', '.template-enabled', false]]) {
    resetAdditional(role);
    const field = additional(selector);
    const pending = message.textContent;
    field.dispatchEvent(new Event('change', { bubbles: true }));
    assert.deepEqual(feedback(), [pending, pending]);
    if (role === 'enabled') field.click();
    else edit(field, value);
    assert.deepEqual(feedback(), ['', ''], role);
    assert.match(additional(`[data-template-status="${role}"]`).textContent, /Library setting.*Unsaved/);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, beforeNamedEdits);
  await saveTemplate({ ...first, subject: 'New subject', body: 'New body', displayName: 'New name', enabled: false });

  assert.equal(controller.discardDraft(), true);
  resetAdditional('subject');
  resetAdditional('subject', second);
  const otherNotice = message.textContent;
  revealAdditional('subject');
  edit(additional('.template-subject'), 'New subject');
  assert.deepEqual(feedback(), [otherNotice, '']);
  await saveTemplate({ ...first, subject: 'New subject' }, { ...second, subject: null });

  assert.equal(controller.discardDraft(), true);
  resetAdditional();
  const siblingNotice = revealAdditional('body');
  edit(additional('.template-subject'), 'Temporary');
  assert.deepEqual(feedback(), ['', siblingNotice]);
  edit(additional('.template-subject'), 'System subject');
  assert.match(additional('[data-template-status="body"]').textContent, /Using system value.*Unsaved/);
  await saveTemplate({ ...first, subject: 'System subject', body: null, displayName: null, enabled: true });

  assert.equal(controller.discardDraft(), true);
  resetAdditional('body');
  revealAdditional('body');
  assert.equal(controller.discardDraft(), true);
  assert.deepEqual(feedback(), ['', '']);
  assert.equal(additional('.template-body').value, 'Library body');
  resetAdditional();
  revealAdditional();
  edit(additional('.template-body'), 'New body');
  assert.deepEqual(feedback(), ['', '']);
  assert.equal(controller.discardDraft(), true);
  resetAdditional('body');
  announce('Later shell message');
  edit(additional('.template-body'), 'New body');
  assert.deepEqual(feedback(), ['', 'Later shell message']);
  resetAdditional('subject');
  edit(body, '{{wrong}}');
  save();
  invalid(body, /{{wrong}}/);
  edit(additional('.template-subject'), 'New subject');
  invalid(body, /{{wrong}}/);
  assert.deepEqual(feedback(), [error.textContent, error.textContent]);

  read = () => response(structuredClone(settings()));
  for (const [raw, display] of [['{{na\r\nïve}}', '{{naïve}}'], ['{{wr\rong}}', '{{wrong}}']]) {
    source.subject = raw;
    override.subject = 'Library';
    assert.equal(await controller.load(), true);
    const before = writes.length;
    edit(subject, '{{bad}}');
    save();
    invalid(subject, /{{bad}}/);
    reset('subject');
    assert.equal(subject.value, display);
    corrected(subject);
    assert.match(message.textContent, /pending.*Save settings/);
    assert.equal(status.textContent, message.textContent);
    assert.equal(writes.length, before);
    await saveTemplate({ ...lineage, subject: null });

    // The rejected request leaves the reset staged. Retyping the same display now pins it.
    edit(subject, 'Manual correction');
    edit(subject, display);
    save();
    invalid(subject, /unsupported placeholder/);
    assert.ok(error.textContent.includes(display));
    assert.equal(writes.length, before + 1);
    edit(subject, draft);
    corrected(subject);
    await saveTemplate({ ...lineage, subject: draft });
  }

  for (const [system, local, display] of [
    ['System', '{{wr\nong}}', '{{wrong}}'],
    ['System', '{{na\r\nïve}}', '{{naïve}}'],
    ['{{na\r\nïve}}', null, '{{naïve}}']
  ]) {
    source.subject = system;
    override.subject = local;
    assert.equal(await controller.load(), true);
    assert.equal(subject.value, display);
    edit(body, draft);
    await saveTemplate({ ...lineage, body: draft });
  }

  // A replacement can have identical display text but a genuinely unsupported raw key.
  source.subject = '{{naïve}}';
  assert.equal(await controller.load(), true);
  const before = writes.length;
  edit(body, draft);
  save();
  invalid(subject, /{{naïve}}/);
  assert.equal(writes.length, before);
  source.subject = 'Summary {{submissionCount}}';
  override.body = null;
  assert.equal(await controller.load(), true);
  corrected(subject);
  assert.equal(body.value, 'First\n{{submissionItems}}');
  edit(subject, 'Manual correction');
  edit(subject, source.subject);
  await saveTemplate({ ...lineage, subject: source.subject });

  const verifyStaffContent = async (target, acceptedRows) => {
    for (const [field, role, label, sibling] of [[subject, 'subject', 'Subject', body], [body, 'body', 'Body', subject]]) {
      const notice = 'Weekly action summary: ' + label + ' is required.';
      const required = posts => assert.deepEqual(validationState(field), {
        invalid: 'true', description: help.id + ' ' + error.id, inline: notice, notice, status: notice, posts
      });
      for (const [blank, content] of [['\u0085', '\uFEFF'], ['\u00A0', 'A'], [' \t\u0085\u2007\u2029', ' \u0085\uFEFF\u00A0 ']]) {
        assert.equal(await controller.load(), true);
        const before = writes.length;
        edit(field, blank);
        save();
        await new Promise(resolve => setImmediate(resolve));
        required(before);
        edit(field, '{{unknown}}');
        invalid(field, /unsupported placeholder {{unknown}}/);
        edit(field, blank);
        required(before);
        edit(field, content);
        corrected(field);
        assert.equal(message.textContent, '');
        assert.equal(status.textContent, '');
        assert.equal(writes.length, before);
        await saveTemplate({ ...target, [role]: content });
      }

      // A sparse sibling edit validates the retained or inherited raw value. Native
      // Subject strips line breaks and Body displays CRLF as LF.
      for (const accepted of acceptedRows) {
        const original = accepted[role];
        for (const value of ['\u0085', '\uFEFF']) {
          accepted[role] = '\r\n' + value;
          assert.equal(await controller.load(), true);
          assert.equal(field.value, (role === 'body' ? '\n' : '') + value);
          edit(sibling, draft);
          if (value === '\u0085') {
            const before = writes.length;
            save();
            await new Promise(resolve => setImmediate(resolve));
            required(before);
          } else {
            await saveTemplate({ ...target, [sibling.dataset.templateField]: draft });
          }
        }
        accepted[role] = original;
      }
    }
  };
  await verifyStaffContent(lineage, [override, source]);

  // A reset rechecks the inherited content even though the operation writes null.
  for (const [raw, blank] of [['\r\n\u0085', true], ['\r\n\uFEFF', false]]) {
    source.subject = raw;
    override.subject = 'Local';
    assert.equal(await controller.load(), true);
    const prior = writes.length;
    edit(subject, '{{wrong}}');
    save();
    invalid(subject, /{{wrong}}/);
    reset('subject');
    assert.equal(writes.length, prior);
    if (blank) {
      invalid(subject, /Subject is required/);
      save();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(writes.length, prior);
      assert.equal(message.textContent, error.textContent);
    } else {
      corrected(subject);
      await saveTemplate({ ...lineage, subject: null });
    }
  }

  // Inherited display, effective preview and sparse Save use different representations.
  // Native inputs strip CR/LF from subjects and normalize CRLF in textareas.
  const patronSettings = settings();
  patronSettings.templatePlaceholders = { suggestion_submitted: ['title'], hold_placed: ['title'], rejected: ['title'] };
  read = () => response(structuredClone(patronSettings));
  for (const [index, key] of ['suggestion_submitted', 'hold_placed', 'rejection:special'].entries()) {
    const parent = { ...source, id: String(42 + index), templateKey: key, displayName: 'Special',
      subject: 'System\r\nsubject', body: 'System\r\nbody' };
    const local = { ...override, id: String(52 + index), templateKey: key, sourceTemplateId: parent.id,
      subject: '\u0085', body: '\uFEFF' };
    patronSettings.stored.configuredSystem.templates.push(parent);
    patronSettings.stored.libraryOverride.templates.push(local);
    patronSettings.stored.templates.push(parent, local);
    patronSettings.customizations.selectedTemplateIds.push(local.id);
    const owner = () => get('[data-template-key="' + key + '"]');
    const input = role => owner().querySelector('[data-template-field="' + role + '"]');
    const useSystem = role => owner().querySelector('[data-template-status="' + role + '"] .settings-use-system').click();
    const check = async (expectedSubject, expectedBody) => {
      const prior = previews.length;
      for (let i = 0; i < 100 && previews.length === prior; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(previews.length, prior + 1, key);
      assert.deepEqual(previews.at(-1), { templateKey: index === 2 ? 'rejected' : key, orgId: '2',
        subject: expectedSubject, body: expectedBody, completeExample: true });
    };
    const prior = writes.length;
    assert.equal(await controller.load(), true);
    assert.equal(input('subject').value, 'Systemsubject');
    assert.equal(input('body').value, '\uFEFF');
    owner().querySelector('[data-template-toggle]').click();
    await check(parent.subject, local.body);
    edit(input('body'), '\u0085');
    edit(input('subject'), '\uFEFF');
    await check('\uFEFF', parent.body);
    useSystem('subject');
    await check(parent.subject, parent.body);
    edit(input('subject'), 'Edit');
    edit(input('subject'), 'Systemsubject');
    await check('Systemsubject', parent.body);
    useSystem('body');
    assert.equal(writes.length, prior);
    await saveTemplate({ templateKey: key, sourceTemplateId: parent.id, subject: 'Systemsubject', body: null });

    parent.subject = 'Changed parent';
    local.subject = '\uFEFF';
    local.body = '\u00a0';
    assert.equal(await controller.load(), true);
    owner().querySelector('[data-template-toggle]').click();
    assert.equal(input('subject').value, '\uFEFF');
    assert.equal(input('body').value, 'System\nbody');
    await check(local.subject, parent.body);
    edit(input('subject'), 'Only subject');
    edit(input('body'), ' ');
    await check('Only subject', parent.body);
    assert.equal(controller.discardDraft(), true);
    edit(input('subject'), 'Only subject');
    await saveTemplate({ templateKey: key, sourceTemplateId: parent.id, subject: 'Only subject' });
  }

  const verifyPatronContent = async (key, custom = false) => {
    const target = custom ? { templateKey: key, isCustom: true } : { templateKey: key };
    for (const role of ['subject', 'body']) {
      for (const [blank, content] of [['\u0085', '\uFEFF'], ['\u00A0', 'A'], [' \u0085\u2029', ' \u0085東京\u00A0 ']]) {
        assert.equal(await controller.load(), true);
        const owner = get('[data-template-key="' + key + '"]');
        const field = owner.querySelector('[data-template-field="' + role + '"]');
        const inline = owner.querySelector('.settings-template-error');
        const description = field.getAttribute('aria-describedby');
        const prior = writes.length;
        edit(field, blank);
        save();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(writes.length, prior, key + ' ' + role + ' must block blank Save');
        assert.match(inline.textContent, new RegExp(role + ' is required', 'i'));
        const notice = inline.textContent;
        edit(field, '\u0085\u00A0');
        assert.deepEqual(feedback(), [notice, notice]);
        assert.equal(field.getAttribute('aria-invalid'), 'true');
        assert.ok(field.getAttribute('aria-describedby').split(' ').includes(inline.id));
        edit(field, content);
        assert.equal(field.hasAttribute('aria-invalid'), false);
        assert.equal(field.getAttribute('aria-describedby'), description);
        assert.equal(inline.textContent, '');
        assert.deepEqual(feedback(), ['', '']);
        assert.equal(writes.length, prior);
        await saveTemplate({ ...target, [role]: content });
      }
    }
  };
  const requiredRow = { ...source, id: '71', templateKey: 'rejection:required', displayName: 'Required',
    subject: 'Raw\r\nsubject', body: 'Raw\r\nbody' };
  const custom = { ...requiredRow, organizationId: '2', isCustom: true };
  const localSettings = settings();
  localSettings.stored.libraryOverride.patron = { pageTitle: 'Saved title' };
  localSettings.stored.configuredSystem.patron = { pageTitle: 'System title' };
  localSettings.stored.libraryOverride.templates.push(custom);
  localSettings.stored.templates.push(custom);
  read = () => response(structuredClone(localSettings));
  await verifyPatronContent(custom.templateKey, true);
  assert.equal(await controller.load(), true);
  const customSubject = get('[data-template-key="rejection:required"] .template-subject');
  edit(customSubject, '\u0085');
  save();
  assert.equal(customSubject.getAttribute('aria-invalid'), 'true');
  resetScalar('pageTitle');
  edit(customSubject, '\uFEFF');
  assert.equal(customSubject.hasAttribute('aria-invalid'), false);
  assert.deepEqual(feedback(), [pendingTitle, pendingTitle]);
  assert.equal(controller.discardDraft(), true);

  controller.setStaff({ id: '21', tenantId: 'tenant', objectId: 'super', role: 'super_admin', organizationId: 1 });
  read = () => {
    const data = settings();
    data.orgId = 'system';
    data.customizations.selectedGroups = [];
    data.customizations.selectedTemplateIds = [];
    data.organization = null;
    data.stored.libraryOverride = null;
    data.stored.systemSettings.patronEmbedAllowedOrigins = [];
    data.stored.templates = [source];
    return response(structuredClone(data));
  };
  for (const [raw, display] of [['{{na\r\nïve}}', '{{naïve}}'], ['{{wr\nong}}', '{{wrong}}']]) {
    source.subject = raw;
    assert.equal(await controller.load(), true);
    assert.equal(subject.value, display);
    edit(body, draft);
    edit(subject, '{{bad}}');
    save();
    invalid(subject, /{{bad}}/);
    edit(subject, display);
    corrected(subject);
    assert.equal(message.textContent, '');
    assert.equal(status.textContent, '');
    await saveTemplate({ templateKey, body: draft });
    assert.equal(controller.discardDraft(), true);
    edit(subject, draft);
    await saveTemplate({ templateKey, subject: draft });
  }
  await verifyStaffContent({ templateKey }, [source]);

  const defaults = await (await read()).json();
  const submission = { ...requiredRow, id: '72', templateKey: 'suggestion_submitted', subject: '\r\n\uFEFF ' };
  defaults.stored.templates.push(requiredRow, submission);
  defaults.stored.configuredSystem.templates.push(requiredRow, submission);
  read = () => response(structuredClone(defaults));
  await verifyPatronContent(requiredRow.templateKey);
  await verifyPatronContent(submission.templateKey);
  controller.dispose();
  console.log('Template corrections follow staff content, inherited resets, current notices and accepted reads');
}).catch(error => { console.error(error); process.exitCode = 1; });
