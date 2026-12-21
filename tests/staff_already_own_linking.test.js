const assert = require('node:assert/strict');
const { fixture } = require('./helpers/staff-controller.cjs');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const source = { id: '91', version: 'v1', title: 'Staff title', author: 'Staff author', identifier: 'STAFF-ID',
  libraryOrgId: 2, libraryOrgName: 'Library', status: 'suggestion', autohold: true, bibid: null,
  bibidStaffVerified: false, notes: 'Saved note', format: 'book', customFields: {}, activity: [],
  capabilities: { canEditIdentifier: true, canChangeBib: true, canChangeWorkflowState: true, allowedActions: ['edit', 'alreadyOwn'] } };
const failure = (status, code, message = code) => Object.assign(new Error(message), { status, response: { code } });

async function setup(ui, initial = source, configuration = {
  availableFormats: ['book', 'ebook'], additionalFieldDefinitions: [], formatRules: {}
}) {
  const { createDetailHost } = await ui.load('detail-host');
  const { createSessionIdentity } = await ui.load('session-identity');
  const { createTitleDetailController } = await ui.load('title-detail');
  const identity = createSessionIdentity();
  identity.accept({ id: '20', role: 'staff', organizationId: 2 });
  const host = createDetailHost({ root: ui.get('#request-dialog') });
  let current = initial, mutate, failDetail = false;
  let exact = body => ({ requestId: body.requestId, libraryOrgId: body.libraryOrgId, bibId: body.bibId,
    title: 'Catalog title', version: current.version });
  let detailRead = null, queueRefreshes = 0;
  const calls = [], lookups = [], announcements = [], receipts = [];
  const controller = createTitleDetailController({ host, sessionIdentity: identity,
    polarisLookup: { open: context => lookups.push(context), close() {}, invalidate() {} },
    copyCreation: { close: () => true, invalidate() {}, hasPendingMutation: () => false },
    announce: (...args) => announcements.push(args), beforeOpen: () => ({ isCurrent: () => true }), beforeClose: () => true,
    isNavigationCurrent: () => true, getNavigationGeneration: () => 1, getScope: () => '2',
    onAlign: async () => ({ scope: '2', commit: () => 1 }), onOpened() {}, onClosed() {},
    getFocusReturn: () => null, refreshQueue: async () => { queueRefreshes += 1; return true; }, queueSequence: () => 1,
    rememberOpened() {}, forgetUnavailable() {},
    onReceipt: (message, owner, attempt) => receipts.push([message === undefined ? 'update' : 'record', attempt]),
    clearReceipt: attempt => receipts.push(['clear', attempt]), request: async (path, init = {}) => {
      calls.push({ path, init });
      if (path.endsWith('/bib-lookup')) return exact(init.body);
      if (init.method) return mutate(init.body);
      if (path.includes('research-configuration')) return {};
      if (path.includes('/title-requests/')) {
        if (failDetail) throw failure(503, 'detail_unavailable');
        if (detailRead) return detailRead(current);
        return current;
      }
      return configuration;
    } });
  await controller.open(current.id); await settle();
  const root = ui.get('#request-dialog');
  const button = label => [...root.querySelectorAll('button')].find(n => n.textContent.trim() === label);
  const input = label => [...root.querySelectorAll('.edit-form label')].find(n => n.firstElementChild.textContent === label)?.querySelector('input, textarea, select');
  const change = (label, text) => { const control = input(label); control.value = text; control.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true })); };
  const apply = () => {
    button('Search Polaris catalog').click();
    lookups.at(-1).apply({ bibId: 9001, title: 'Catalog title' }, { bibId: 9001, title: 'Catalog title' });
  };
  return { controller, identity, root, calls, lookups, announcements, receipts, button, input, change, apply,
    posts: () => calls.filter(c => c.path.endsWith('/action')),
    setExact: fn => { exact = fn; },
    setMutation: fn => { mutate = fn; }, setCurrent: next => { current = next; }, failDetail: yes => { failDetail = yes; },
    setDetailRead: fn => { detailRead = fn; }, queueRefreshes: () => queueRefreshes,
    final: () => root.querySelector('.bib-link-panel .primary-button'),
    async show(next) { current = next; await controller.open(next.id); await settle(); },
    dispose() { controller.dispose(); host.dispose(); } };
}

(async () => {
  for (const [key, label] of [['title', 'Title'], ['author', 'Author'], ['identifier', 'Identifier']]) await fixture(async ui => {
    const initial = { ...source, claimedByStaffUserId: '20' };
    const t = await setup(ui, initial);
    try {
      t.change(label, 'BookOne');
      const current = { ...initial, version: 'v2', [key]: 'Book\r\nOne' };
      t.setCurrent(current);
      t.setMutation(() => { throw failure(409, 'stale_version'); });
      t.button('Save changes').click(); await settle();
      assert.equal(t.input('Unsaved ' + key).value, 'BookOne');
      assert.equal(t.input('Saved ' + key).value, 'Book\nOne');
      assert.equal(t.button('Use draft for ' + key), undefined,
        'Applying the new baseline display would silently consume the draft');
      assert.equal(t.controller.isDirty(), true);
      t.change('Notes', 'Separate edit');
      t.setMutation(body => ({ committed: true, request: { ...current, version: 'v3', notes: body.notes } }));
      t.button('Save changes').click(); await settle();
      assert.equal(t.posts()[1].init.body.version, 'v2');
      assert.equal(t.posts()[1].init.body[key], current[key]);
      assert.equal(t.input('Unsaved ' + key).value, 'BookOne');
      t.button('Discard draft for ' + key).click();
      assert.equal(t.controller.isDirty(), false);
      t.change(label, 'Different draft');
      t.setCurrent({ ...current, version: 'v4', [key]: 'Another\r\nchange' });
      t.setMutation(() => { throw failure(409, 'stale_version'); });
      t.button('Save changes').click(); await settle();
      t.button('Use draft for ' + key).click();
      assert.equal(t.input(label).value, 'Different draft');
      assert.equal(t.input('Unsaved ' + key), undefined);
      assert.equal(t.button('Save changes').disabled, false);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, claimedByStaffUserId: '20', bibid: 9001, bibidStaffVerified: true,
      title: '\uFEFF\rBook', author: 'Name\n\uFEFF', identifier: '\uFEFF\r\nID99' };
    const t = await setup(ui, initial);
    try {
      assert.equal(t.controller.isDirty(), false);
      t.change('Notes', 'Only notes');
      t.setMutation(() => { throw failure(400, 'invalid_notes'); });
      t.button('Save changes').click(); await settle();
      for (const key of ['title', 'author', 'identifier']) assert.equal(t.posts()[0].init.body[key], initial[key]);
      t.change('Identifier', '\u0085ID99\u0085');
      t.button('Save changes').click(); await settle();
      assert.equal(t.posts()[1].init.body.identifier, 'ID99');
      t.change('Identifier', 'ID99');
      assert.match(t.root.querySelector('.pending-audit-preview').textContent, /identifier, BIB verification/);
      t.button('Already own').click(); await settle();
      t.button('Confirm and move to Pending hold').click(); await settle();
      assert.equal(t.posts().length, 2);
      assert.match(t.root.querySelector('.action-choice [role=alert]').textContent, /Save or revert the identifier change/);
    } finally { t.dispose(); }
  });

  for (const separator of ['\r', '\n', '\r\n']) await fixture(async ui => {
    const initial = { ...source, title: 'Book' + separator + 'One', author: 'A' + separator + 'B',
      identifier: 'ID' + separator + '99', claimedByStaffUserId: '20', bibid: 9001, bibidStaffVerified: true };
    const t = await setup(ui, initial);
    try {
      const preview = () => t.root.querySelector('.pending-audit-preview').textContent;
      assert.equal(t.controller.isDirty(), false);
      assert.equal(t.button('Save changes').disabled, true);
      t.change('Identifier', 'different');
      assert.equal(preview(), 'Pending changes (not saved): identifier, BIB verification.');
      t.change('Identifier', 'ID99');
      assert.equal(t.controller.isDirty(), false);
      t.change('Title', 'Temporary');
      t.button('Revert changes').click(); await settle();
      assert.equal(t.input('Title').value, 'BookOne');
      assert.equal(t.button('Save changes').disabled, true);
      t.change('Exact publication date', '2027-01-01');
      assert.equal(preview(), 'Pending changes (not saved): exact publication date.');
      t.setMutation(() => { throw failure(400, 'invalid_date'); });
      t.button('Save changes').click(); await settle();
      const body = t.posts()[0].init.body;
      for (const key of ['title', 'author', 'identifier', 'version', 'bibid']) assert.equal(body[key], initial[key]);
      assert.equal(body.staffSelectedBibId, undefined);
      t.change('Title', 'New title'); t.change('Author', ''); t.change('Identifier', '');
      t.button('Save changes').click(); await settle();
      const edit = t.posts()[1].init.body;
      assert.equal(edit.title, 'New title');
      assert.equal(edit.author, '');
      assert.equal(edit.identifier, null);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, identifier: 'Saved\r\nID', status: 'hold_placed', bibid: 9001, bibidStaffVerified: true,
      capabilities: { ...source.capabilities, canEditIdentifier: false, canChangeBib: false, allowedActions: ['edit'] } };
    const t = await setup(ui, initial);
    try {
      assert.equal(t.input('Identifier').disabled, true);
      assert.equal(t.controller.isDirty(), false);
      t.change('Author', 'New author');
      t.setMutation(() => ({ committed: true, request: { ...initial, author: 'New author', version: 'v2' } }));
      t.button('Save changes').click(); await settle();
      assert.equal(t.posts()[0].init.body.identifier, initial.identifier);
      assert.equal(t.posts()[0].init.body.author, 'New author');
      assert.equal(t.controller.isDirty(), false);
    } finally { t.dispose(); }
  });

  for (const [bibid, autohold] of [[9001, false], [null, false], [9001, true], [null, true]]) await fixture(async ui => {
    const initial = { ...source, bibid, bibidStaffVerified: bibid !== null, autohold };
    const t = await setup(ui, initial);
    try {
      t.change('Identifier', 'Unsaved identifier');
      t.change('Notes', 'Keep these notes');
      t.button('Already own').click(); await settle();
      if (bibid === null) t.apply();
      const confirm = () => bibid === null ? t.final()
        : t.button(autohold ? 'Confirm and move to Pending hold' : 'Confirm and close without a hold');
      const saved = { ...initial, status: autohold ? 'hold_placed' : 'closed', version: 'v2',
        bibid: 9001, bibidStaffVerified: true, capabilities: { ...initial.capabilities,
          canEditIdentifier: false, canChangeBib: false, allowedActions: ['edit', autohold ? 'close' : 'reopen'] } };
      t.setMutation(() => ({ ...saved, committed: true, finalStatus: autohold ? 'pending_hold' : 'closed' }));

      confirm().click(); await settle();
      assert.equal(t.posts().length, 0, 'Already own waits for staff to resolve the identifier draft');
      assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
      const feedback = t.root.querySelector(bibid === null ? '.bib-link-panel [role=alert]' : '.action-choice [role=alert]');
      assert.match(feedback.textContent, /Save or revert the identifier change/);
      assert.equal(t.input('Identifier').value, 'Unsaved identifier');

      t.change('Identifier', initial.identifier);
      if (bibid === null) t.apply();
      confirm().click(); await settle();
      assert.equal(t.posts().length, 1);
      assert.equal(ui.get('#request-dialog-status').textContent, autohold ? 'Hold placed' : 'Closed');
      assert.equal(t.input('Identifier').disabled, true);
      assert.equal(t.input('Identifier').value, initial.identifier);
      assert.equal(t.input('Notes').value, 'Keep these notes');
      assert.equal(t.controller.isDirty(), true);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, autohold: false };
    const t = await setup(ui, initial);
    try {
      t.button('Already own').click(); await settle();
      t.input('Automatically place hold').click();
      let finishRead;
      t.setDetailRead(() => new Promise(resolve => { finishRead = resolve; }));
      t.setMutation(() => ({ committed: true, refreshUnavailable: true, finalStatus: 'suggestion', request: null }));
      t.button('Save changes').click(); await settle();
      assert.equal(typeof finishRead, 'function', 'The save is waiting for a follow-up read');
      t.root.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      assert.equal(t.root.querySelector('.action-choice'), null, 'Escape dismisses the review during the read');
      finishRead({ ...initial, version: 'v2', autohold: true }); await settle();
      assert.equal(t.root.open, true);
      assert.equal(t.input('Automatically place hold').checked, true);
      assert.equal(t.root.querySelector('.action-choice'), null, 'A successful detail refresh leaves the canceled review dismissed');
      assert.equal(t.calls.filter(call => call.path.endsWith('/bib-lookup')).length, 1);
      assert.deepEqual(t.posts().map(call => call.init.body.action), ['edit']);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid: 9001, autohold: false });
    try {
      t.button('Already own').click(); await settle();
      t.input('Automatically place hold').click();
      t.setMutation(() => {
        // The authenticated request wrapper revokes the view before rethrowing this response.
        t.controller.signedOut();
        t.identity.clear();
        throw Object.assign(failure(403, 'staff_scope_forbidden'), {
          response: { code: 'staff_scope_forbidden', accessAllowed: false }
        });
      });
      t.button('Save changes').click(); await settle();
      assert.equal(t.root.open, false);
      assert.equal(t.button('Retry current request'), undefined);
      assert.equal(t.calls.filter(call => call.path.endsWith('/title-requests/91')).length, 1,
        'The retired dialog does not start a recovery read');
      assert.deepEqual(t.posts().map(call => call.init.body.action), ['edit']);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid: 9001, bibidStaffVerified: true });
    try {
      t.button('Already own').click(); await settle();
      const autoHold = t.input('Automatically place hold');
      autoHold.click();
      t.button('Search for a different record').click();
      t.lookups.at(-1).apply({ bibId: 9002 }, { bibId: 9002 });
      assert.equal(t.final().disabled, true, 'Replacement BIB confirmation waits for the hold preference');
      assert.match(t.root.querySelector('.bib-link-panel [role=alert]:not([hidden])').textContent, /Save the automatic-hold change/);
      t.final().click();
      assert.equal(t.posts().length, 0);
      autoHold.click();
      assert.equal(t.final().disabled, false, 'Reverting to the saved preference releases confirmation');
      autoHold.checked = false;
      t.final().click();
      assert.equal(t.posts().length, 0, 'The final action also rechecks the current checkbox value');
      autoHold.click();
      t.setMutation(() => ({ committed: true, request: { ...source, status: 'pending_hold',
        version: 'v2', bibid: 9002, bibidStaffVerified: true } }));
      t.final().click(); await settle();
      assert.deepEqual(t.posts().map(call => call.init.body), [
        { version: 'v1', action: 'alreadyOwn', bibid: 9002, staffSelectedBibId: 9002 }
      ]);
    } finally { t.dispose(); }
  });

  for (const dismiss of ['BIB edit', 'search']) await fixture(async ui => {
    const initial = { ...source, bibid: 9001, autohold: false };
    const t = await setup(ui, initial);
    try {
      t.button('Already own').click(); await settle();
      t.input('Automatically place hold').click();
      t.setMutation(() => {
        t.setCurrent({ ...initial, version: 'v2', autohold: true });
        t.failDetail(true);
        return { committed: true, refreshUnavailable: true, finalStatus: 'suggestion', request: null };
      });
      t.button('Save changes').click(); await settle();
      assert.ok(t.button('Retry current request'));
      if (dismiss === 'BIB edit') t.change('BIB ID', '9002');
      else t.button('Search for a different record').click();
      assert.equal(t.root.querySelector('.action-choice'), null);
      assert.ok(t.button('Retry current request'), 'Retry survives dismissal of the match review');
      t.change('Notes', 'Keep through recovery');
      t.failDetail(false);
      t.button('Retry current request').click(); await settle();
      assert.equal(t.button('Retry current request'), undefined);
      assert.equal(t.root.querySelector('.action-choice'), null, 'A refresh cannot revive a dismissed review');
      assert.equal(t.input('BIB ID').value, dismiss === 'BIB edit' ? '9002' : '9001');
      assert.equal(t.input('Notes').value, 'Keep through recovery');
      assert.equal(t.button('Save changes').disabled, false);
      assert.deepEqual(t.posts().map(call => call.init.body.action), ['edit']);
    } finally { t.dispose(); }
  });

  for (const moveFocus of [false, true]) await fixture(async ui => {
    const initial = { ...source, bibid: 9001, autohold: false };
    const t = await setup(ui, initial);
    try {
      t.button('Already own').click(); await settle();
      t.input('Automatically place hold').click();
      let finish;
      t.setExact(() => new Promise(resolve => { finish = resolve; }));
      t.setMutation(() => ({ committed: true, request: { ...initial, autohold: true, version: 'v2' } }));
      t.button('Save changes').click(); await settle();
      const heading = t.root.querySelector('.action-choice h3');
      assert.equal(document.activeElement, heading, 'Focus waits on the heading during the new lookup');
      const search = t.button('Search for a different record');
      if (moveFocus) search.focus();
      finish({ bibId: 9001, requestId: initial.id, libraryOrgId: 2, version: 'v2', title: 'Verified title' });
      await settle();
      assert.equal(document.activeElement, moveFocus ? search : t.button('Confirm and move to Pending hold'));
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001 };
    const t = await setup(ui, initial);
    try {
      t.change('Notes', 'Keep my draft');
      t.setCurrent({ ...initial, version: 'v2', author: 'Concurrent staff edit' });
      t.button('Already own').click(); await settle();
      const retry = () => t.button('Retry current request');
      assert.equal(document.activeElement, retry());
      assert.match(t.root.querySelector('.request-workflow-panel [role=alert]').textContent, /request or catalog match changed/);
      assert.equal(t.button('Save changes').disabled, true);
      t.button('Cancel').click();
      t.root.querySelector('.edit-form').dispatchEvent(new ui.dom.window.Event('submit', { bubbles: true, cancelable: true }));
      assert.equal(t.posts().length, 0, 'Cancel cannot release the stale save gate');
      t.failDetail(true);
      retry().click(); await settle();
      assert.equal(t.button('Save changes').disabled, true);
      assert.equal(t.input('Notes').value, 'Keep my draft');
      assert.equal(retry().disabled, false);
      t.failDetail(false);
      let finish;
      t.setDetailRead(current => new Promise(resolve => { finish = () => resolve(current); }));
      retry().click();
      t.change('Notes', 'Keep my latest draft');
      finish(); await settle();
      assert.equal(t.root.querySelector('.action-choice'), null, 'A canceled review stays closed');
      assert.equal(t.input('Author').value, 'Concurrent staff edit');
      assert.equal(t.input('Notes').value, 'Keep my latest draft');
      assert.equal(t.button('Save changes').disabled, false);
      assert.equal(t.posts().length, 0, 'Refreshing leaves the request unchanged');
      t.setMutation(body => ({ committed: true, request: { ...initial, version: 'v3',
        author: 'Concurrent staff edit', notes: body.notes } }));
      t.button('Save changes').click(); await settle();
      assert.equal(t.posts()[0].init.body.version, 'v2');
      assert.equal(t.posts()[0].init.body.notes, 'Keep my latest draft');
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true };
    const t = await setup(ui, initial);
    try {
      t.change('Identifier', 'Unsaved identifier');
      t.setCurrent({ ...initial, version: 'v2', status: 'hold_placed', capabilities: { ...initial.capabilities,
        canEditIdentifier: false, canChangeBib: false, allowedActions: ['edit', 'close'] } });
      t.button('Already own').click(); await settle();
      t.change('BIB ID', '9002');
      t.button('Retry current request').click(); await settle();

      assert.equal(ui.get('#request-dialog-status').textContent, 'Hold placed');
      assert.equal(t.input('Identifier').disabled, true);
      assert.equal(t.input('Identifier').value, 'STAFF-ID');
      assert.equal(t.input('BIB ID').disabled, true);
      assert.equal(t.input('BIB ID').value, '9001');
      assert.equal(t.input('Unsaved identifier').value, 'Unsaved identifier');
      assert.equal(t.input('Unsaved BIB ID').value, '9002');
      assert.equal(t.input('Unsaved identifier').readOnly, true);
      assert.doesNotMatch(t.root.querySelector('.request-save-state').textContent, /All changes saved/);
      assert.equal(t.button('Save changes').disabled, true);
      assert.equal(t.posts().length, 0);
      assert.equal(t.controller.inspectDeparture().dirty, true);

      t.change('Notes', 'A separate edit');
      t.setMutation(() => { throw new TypeError('Failed to fetch'); });
      t.button('Save changes').click(); await settle();
      assert.equal(t.input('Notes').value, 'A separate edit');
      assert.equal(t.input('Unsaved identifier').value, 'Unsaved identifier');
      assert.equal(t.button('Save changes').disabled, false);

      t.setMutation(body => ({ committed: true, request: {
        ...initial, status: 'hold_placed', version: 'v3', notes: body.notes,
        capabilities: { ...initial.capabilities, canEditIdentifier: false, canChangeBib: false, allowedActions: ['edit', 'close'] }
      } }));
      t.button('Save changes').click(); await settle();
      assert.equal(t.input('Notes').value, 'A separate edit');
      assert.equal(t.input('Identifier').value, initial.identifier);
      assert.equal(t.input('Unsaved identifier').value, 'Unsaved identifier');
      assert.equal(t.input('Unsaved BIB ID').value, '9002');
      assert.equal(t.controller.inspectDeparture().dirty, true);
      assert.equal(t.button('Save changes').disabled, true);
      t.button('Revert changes').click(); await settle();
      assert.equal(t.input('Unsaved identifier'), undefined);
      assert.equal(t.controller.inspectDeparture().dirty, false);
    } finally { t.dispose(); }
  });

  for (const useDraft of [true, false]) await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true, title: 'Book\rOne', identifier: 'ID\r\n1', customFields: {
      localNote: 'Saved library note',
      editionNote: { label: 'Edition note', type: 'textarea', value: 'Saved line one\r\nSaved line two' }
    } };
    const t = await setup(ui, initial, {
      availableFormats: ['book'],
      additionalFieldDefinitions: [
        { key: 'localNote', label: 'Library note', type: 'textarea' },
        { key: 'editionNote', label: 'Edition note', type: 'textarea' }
      ],
      formatRules: { book: { customFields: { localNote: { mode: 'optional' }, editionNote: { mode: 'optional' } } } }
    });
    try {
      const initiallyDirty = t.controller.isDirty();
      t.change('Title', 'My title');
      t.change('Notes', 'My notes\nSecond line');
      t.change('Author', 'Separate draft');
      t.change('Library note', 'My library note');
      const current = { ...initial, version: 'v2', title: 'BookOne', notes: 'Other staff notes', customFields: {
        localNote: 'Other staff library note',
        editionNote: { ...initial.customFields.editionNote, value: 'Other staff line one\r\nOther staff line two' }
      } };
      t.setCurrent(current);
      t.button('Already own').click(); await settle();
      t.button('Retry current request').click(); await settle();
      assert.equal(t.input('Notes').value, current.notes);
      assert.equal(t.input('Saved notes').value, current.notes);
      assert.equal(t.input('Saved title').value, current.title, 'A concurrent edit can leave the same single-line display');
      assert.equal(t.input('Unsaved title').value, 'My title');
      assert.equal(t.input('Unsaved identifier'), undefined);
      assert.equal(t.input('Unsaved notes').value, 'My notes\nSecond line');
      assert.equal(t.input('Unsaved notes').readOnly, true);
      assert.equal(t.input('Author').value, 'Separate draft');
      assert.equal(t.input('Library note').value, 'Other staff library note');
      assert.equal(t.input('Unsaved Library note').value, 'My library note');
      assert.equal(t.input('Edition note').value, 'Other staff line one\nOther staff line two');
      assert.equal(t.input('Unsaved Edition note'), undefined, 'An untouched textarea must not appear as a draft');
      assert.equal(initiallyDirty, false, 'Loading a saved textarea must leave the editor clean');
      assert.equal(t.posts().length, 0);

      t.setMutation(body => {
        const updated = { ...current, version: body.version === 'v2' ? 'v3' : 'v4', notes: body.notes, author: body.author,
          customFields: body.customFields };
        t.setCurrent(updated);
        return { committed: true, request: updated };
      });
      t.button('Save changes').click(); await settle();
      assert.equal(t.posts()[0].init.body.notes, current.notes);
      assert.equal(t.posts()[0].init.body.title, current.title);
      assert.equal(t.posts()[0].init.body.identifier, current.identifier);
      assert.equal(t.posts()[0].init.body.version, 'v2');
      assert.equal(t.posts()[0].init.body.customFields.localNote.value, 'Other staff library note');
      assert.equal(t.posts()[0].init.body.customFields.editionNote.value, current.customFields.editionNote.value,
        'Saving a separate edit preserves the stored line endings');
      assert.equal(t.input('Unsaved notes').value, 'My notes\nSecond line');
      assert.equal(t.controller.inspectDeparture().dirty, true);
      t.button(useDraft ? 'Use draft for notes' : 'Discard draft for notes').click();
      assert.equal(t.input('Unsaved notes'), undefined);
      assert.equal(document.activeElement, t.input('Notes'));
      assert.equal(t.input('Notes').value, useDraft ? 'My notes\nSecond line' : current.notes);
      assert.equal(t.button('Save changes').disabled, !useDraft);
      if (useDraft) {
        t.button('Save changes').click(); await settle();
        assert.equal(t.posts()[1].init.body.notes, 'My notes\nSecond line');
      }
      assert.equal(t.input('Unsaved Library note').value, 'My library note');
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true, autohold: false };
    const t = await setup(ui, initial);
    try {
      t.change('Notes', 'Save this after Already own');
      t.apply();
      const closed = { ...initial, version: 'v2', status: 'closed', capabilities: {
        ...initial.capabilities, canEditIdentifier: false, canChangeBib: false, allowedActions: ['edit', 'reopen']
      } };
      t.setMutation(body => {
        if (body.action === 'alreadyOwn') {
          t.setCurrent(closed);
          return { committed: true, request: closed };
        }
        if (Object.hasOwn(body, 'staffSelectedBibId')) throw failure(409, 'identifier_locked_by_stage');
        return { committed: true, request: { ...closed, version: 'v3', title: body.title, notes: body.notes } };
      });
      t.button('Already own').click(); await settle();
      t.button('Confirm and close without a hold').click(); await settle();
      assert.equal(ui.get('#request-dialog-status').textContent, 'Closed');
      assert.equal(t.input('BIB ID').disabled, true);
      assert.equal(t.input('Notes').value, 'Save this after Already own');
      t.button('Save changes').click(); await settle();
      const edit = t.posts()[1].init.body;
      assert.equal(edit.action, 'edit');
      assert.equal(edit.version, 'v2');
      assert.equal(Object.hasOwn(edit, 'staffSelectedBibId'), false);
      assert.equal(edit.notes, 'Save this after Already own');
      assert.equal(t.input('Notes').value, edit.notes);
      assert.equal(t.controller.inspectDeparture().dirty, false);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true };
    const pending = { ...initial, version: 'v2', status: 'pending_hold',
      capabilities: { ...initial.capabilities, allowedActions: ['edit'] } };
    const locked = { ...pending, capabilities: {
      canEditIdentifier: false, canChangeBib: false, canChangeWorkflowState: false,
      allowedActions: [], blockingReason: 'hold_operation_incomplete'
    } };
    const t = await setup(ui, initial);
    try {
      t.change('Notes', 'Save this after Already own');
      t.button('Already own').click(); await settle();
      t.setMutation(() => ({ committed: true, request: pending }));
      t.button('Confirm and move to Pending hold').click(); await settle();
      t.change('Identifier', 'Unsaved identifier');
      t.setCurrent(locked);
      t.setMutation(() => { throw failure(409, 'hold_operation_incomplete'); });
      t.button('Save changes').click(); await settle();

      assert.equal(t.posts().length, 2, 'Refreshing does not repeat the rejected edit');
      assert.equal(t.input('Notes').value, 'Save this after Already own');
      assert.equal(t.input('Identifier').value, initial.identifier);
      assert.equal(t.input('Identifier').disabled, true);
      assert.equal(t.input('Unsaved identifier')?.value, 'Unsaved identifier');
      assert.equal(t.input('Unsaved identifier').readOnly, true);
      assert.equal(t.controller.isDirty(), true);

      t.setMutation(body => ({ committed: true, request: { ...locked, version: 'v3', notes: body.notes } }));
      t.button('Save changes').click(); await settle();
      const edit = t.posts()[2].init.body;
      assert.equal(edit.identifier, initial.identifier);
      assert.equal(edit.notes, 'Save this after Already own');
      assert.equal(t.input('Unsaved identifier').value, 'Unsaved identifier');
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true };
    const t = await setup(ui, initial);
    try {
      t.change('Title', initial.title + ' ');
      t.change('Author', initial.author + ' ');
      t.change('BIB ID', '0009001');
      assert.equal(t.controller.isDirty(), false);
      const draftNote = initial.notes + ' ';
      t.change('Notes', draftNote);
      const current = { ...initial, version: 'v2', title: 'Concurrent title', author: 'Concurrent author', bibid: 9002 };
      t.setCurrent(current);
      t.button('Already own').click(); await settle();
      t.button('Retry current request').click(); await settle();
      assert.equal(t.input('Title').value, current.title);
      assert.equal(t.input('Author').value, current.author);
      assert.equal(t.input('Unsaved title'), undefined, 'Trailing space alone must not restore an old title');
      assert.equal(t.input('Unsaved author'), undefined);
      assert.equal(t.input('Unsaved BIB ID'), undefined, 'Leading zeros alone must not restore an old BIB');
      assert.equal(t.input('Notes').value, draftNote, 'Notes preserve meaningful whitespace');
      assert.equal(t.posts().length, 0);

      t.setMutation(body => ({ committed: true, request: { ...current, version: 'v3', notes: body.notes } }));
      t.button('Save changes').click(); await settle();
      const edit = t.posts()[0].init.body;
      assert.equal(edit.title, current.title);
      assert.equal(edit.author, current.author);
      assert.equal(edit.bibid, current.bibid);
      assert.equal(edit.notes, draftNote);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true };
    const t = await setup(ui, initial);
    try {
      t.change('Notes', 'Keep during retry');
      t.button('Already own').click(); await settle();
      const confirm = t.button('Confirm and move to Pending hold');
      const message = 'Catalog validation is temporarily unavailable.';
      t.setMutation(() => { throw failure(503, 'bib_validation_unavailable', message); });
      confirm.click(); await settle();
      assert.equal(t.root.querySelector('.action-choice [role=alert]')?.textContent, message);
      assert.equal(confirm.disabled, false);
      assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
      assert.equal(t.input('Notes').value, 'Keep during retry');
      t.setMutation(() => ({ committed: true, request: { ...initial, version: 'v2', status: 'pending_hold' } }));
      confirm.click(); await settle();
      assert.equal(t.posts().length, 2);
      assert.equal(ui.get('#request-dialog-status').textContent, 'Pending hold');
      assert.equal(t.input('Notes').value, 'Keep during retry');
    } finally { t.dispose(); }
  });

  for (const [committed, failFirstRead] of [[false, false], [false, true], [true, false]]) await fixture(async ui => {
    const initial = { ...source, bibid: 9001 };
    const t = await setup(ui, initial);
    try {
      t.change('Notes', 'Keep through a lost response');
      t.button('Already own').click(); await settle();
      assert.ok(t.button('Confirm and move to Pending hold'));
      t.setMutation(body => {
        if (committed) t.setCurrent({ ...initial, version: 'v2', notes: body.notes });
        t.failDetail(failFirstRead);
        throw new TypeError('Failed to fetch');
      });
      t.button('Save changes').click(); await settle();
      if (failFirstRead) {
        assert.equal(t.input('Notes').value, 'Keep through a lost response');
        assert.equal(t.button('Save changes').disabled, true);
        assert.equal(t.button('Confirm and move to Pending hold').disabled, true);
        assert.deepEqual(t.receipts.map(([action]) => action), ['record']);
        t.failDetail(false);
        t.button('Retry current request').click(); await settle();
      }

      assert.equal(t.input('Notes').value, 'Keep through a lost response');
      assert.equal(t.controller.isDirty(), !committed);
      assert.equal(t.button('Save changes').disabled, committed);
      assert.deepEqual(t.receipts.map(([action]) => action), ['record', 'update', 'clear']);
      assert.equal(t.receipts[0][1], t.receipts[1][1]);
      assert.equal(t.receipts[0][1], t.receipts[2][1]);
      assert.equal(t.posts().length, 1, 'Recovery only reads the request');
      if (!committed) {
        t.setMutation(body => ({ committed: true, request: { ...initial, version: 'v2', notes: body.notes } }));
        t.button('Save changes').click(); await settle();
        assert.equal(t.posts()[1].init.body.notes, 'Keep through a lost response');
        assert.equal(t.controller.isDirty(), false);
      }
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001 };
    const t = await setup(ui, initial);
    try {
      let finishLookup, rejectSave;
      t.setExact(() => new Promise(resolve => { finishLookup = resolve; }));
      t.change('Notes', 'Draft during the catalog check');
      t.button('Already own').click();
      t.setMutation(() => new Promise((_, reject) => { rejectSave = reject; }));
      t.button('Save changes').click();
      const current = { ...initial, version: 'v2', author: 'Concurrent staff edit' };
      t.setCurrent(current);
      finishLookup({ requestId: source.id, libraryOrgId: 2, bibId: 9001, version: 'v2' });
      await settle();
      t.setExact(body => ({ ...body, version: 'v2', title: 'Current catalog match' }));
      rejectSave(failure(409, 'stale_version'));
      await settle();
      assert.equal(t.input('Notes').value, 'Draft during the catalog check');
      assert.equal(t.input('Author').value, 'Concurrent staff edit');
      assert.match(t.root.querySelector('.action-choice').textContent, /Current catalog match/);
      assert.equal(t.posts().length, 1, 'A refresh never repeats the stale write');
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9001, bibidStaffVerified: true };
    const t = await setup(ui, initial);
    try {
      const saved = { ...initial, version: 'v2', notes: 'First saved note' };
      let finishLookup, finishSaveRead;
      t.setExact(body => new Promise(resolve => {
        finishLookup = () => resolve({ ...body, version: initial.version,
          queueActions: { useBib: { blockingReason: 'stale_version' } } });
      }));
      t.setDetailRead(() => new Promise(resolve => { finishSaveRead = resolve; }));
      t.change('Notes', saved.notes);
      t.button('Already own').click();
      t.setMutation(() => ({ committed: true, refreshUnavailable: true, finalStatus: 'suggestion', request: null }));
      t.button('Save changes').click(); await settle();
      assert.equal(typeof finishSaveRead, 'function', 'The committed save is waiting for details');

      finishLookup(); await settle();
      t.setCurrent(saved);
      t.setDetailRead(null);
      t.setExact(body => ({ ...body, version: saved.version, title: 'Current catalog match' }));
      t.button('Retry current request').click(); await settle();
      assert.equal(t.queueRefreshes(), 1, 'Retry refreshes the queue before the original read finishes');
      assert.equal(t.input('Notes').disabled, false);
      t.change('Notes', 'Note typed after retry');

      finishSaveRead(saved); await settle();
      assert.equal(t.input('Notes').value, 'Note typed after retry');
      assert.equal(t.button('Save changes').disabled, false);
      assert.equal(t.posts().length, 1);
      assert.equal(t.queueRefreshes(), 2, 'The committed save still refreshes the queue');
      assert.deepEqual(t.receipts.map(([action]) => action), ['record', 'clear']);
      assert.equal(t.receipts[0][1], t.receipts[1][1]);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid: 9001 });
    try {
      t.change('BIB ID', '9002');
      t.button('Already own').click();
      assert.equal(t.calls.filter(call => call.path.endsWith('/bib-lookup')).length, 0);
      assert.match(t.root.querySelector('.request-workflow-panel [role=alert]').textContent, /Save or revert the changed BIB ID/);
      t.change('BIB ID', '9001');
      assert.equal(t.root.querySelector('.request-workflow-panel [role=alert]'), null);
      t.button('Already own').click(); await settle();
      t.input('BIB ID').focus();
      t.change('BIB ID', '9002');
      assert.equal(t.root.querySelector('.action-choice'), null);
      assert.match(t.root.querySelector('.request-workflow-panel [role=alert]').textContent, /Save or revert the changed BIB ID/);
      assert.equal(document.activeElement, t.input('BIB ID'));
    } finally { t.dispose(); }
  });

  for (const bibid of [null, -2]) await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid });
    try {
      t.change('Title', 'Unsaved title'); t.change('Notes', 'Unsaved note');
      t.root.querySelector('[role=tab][aria-controls$="-activity"]').click();
      t.button('Already own').click();
      assert.equal(t.root.open, true);
      assert.equal(t.root.querySelector('.bib-link-panel').hidden, false);
      assert.match(t.root.querySelector('.bib-link-panel h3').textContent, /^Link a catalog record to continue$/);
      assert.equal(t.root.querySelector('[aria-selected=true]').textContent, 'Details');
      assert.equal(document.activeElement, t.button('Search Polaris catalog'));
      assert.equal(t.final().textContent.trim(), 'Save Bib ID and move to Pending hold');
      t.final().click(); await settle();
      assert.match(t.root.querySelector('.bib-link-panel [role=alert]').textContent, bibid > 0 ? /verify/ : /positive Polaris/);
      assert.equal(t.posts().length, 0);
      t.apply();
      assert.equal(t.input('Title').value, 'Unsaved title', 'Linking must not merge catalog text into other draft fields');
      assert.equal(t.input('Notes').value, 'Unsaved note');
      assert.equal(t.posts().length, 0, 'Selection alone cannot mutate');
      let complete;
      t.setMutation(() => new Promise(resolve => { complete = resolve; }));
      t.final().click(); t.final().click(); await settle();
      assert.equal(t.posts().length, 1);
      assert.deepEqual(t.posts()[0].init.body, { version: 'v1', action: 'alreadyOwn', bibid: 9001, staffSelectedBibId: 9001 });
      t.root.dispatchEvent(new ui.dom.window.Event('cancel', { cancelable: true })); await settle();
      assert.equal(t.root.open, true, 'Escape cannot close a pending action');
      complete({ committed: true, request: { ...source, version: 'v2', bibid: 9001, bibidStaffVerified: true, status: 'pending_hold' } });
      await settle();
      assert.equal(t.input('BIB ID').value, '9001');
      assert.equal(t.input('Title').value, 'Unsaved title'); assert.equal(t.input('Notes').value, 'Unsaved note');
      assert.equal(t.controller.isDirty(), true);
      assert.match(t.root.querySelector('.bib-link-outcome').textContent, /Pending hold.*Other request edits remain unsaved/);
      assert.equal(t.root.querySelector('.bib-link-panel').hidden, true);
    } finally { t.dispose(); }
  });

  for (const verified of [true, false]) await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid: 9001, bibidStaffVerified: verified, autohold: verified });
    try {
      let resolveLookup;
      t.setExact(() => new Promise(resolve => { resolveLookup = resolve; }));
      t.change('Notes', 'Draft before checking');
      t.button('Already own').click();
      const lookup = t.calls.at(-1);
      assert.deepEqual(lookup.init.body, { requestId: source.id, libraryOrgId: 2, mode: 'bib', bibId: 9001, includePatronHolds: false });
      const panel = t.root.querySelector('.action-choice');
      assert.equal(panel.querySelector('[role=status]').textContent, 'Checking BIB ID in Polaris…');
      assert.equal(document.getElementById(document.activeElement.getAttribute('aria-describedby')).textContent,
        'Checking BIB ID in Polaris…');
      assert.equal(panel.querySelector('[type=submit]'), null);
      resolveLookup({ requestId: source.id, libraryOrgId: 2, version: 'v1', bibId: 9001,
        title: 'Catalog <title>', author: verified ? 'Returned author' : null,
        publication: verified ? '2026' : null, edition: 'Second edition',
        queueActions: { useBib: { allowed: false, blockingReason: 'holdings_unavailable' } } });
      await settle();
      assert.equal(panel.querySelector('h3').textContent, 'Confirm the catalog match');
      assert.equal(panel.querySelector('[role=status]').textContent, 'Is this the right catalog record for this request?');
      assert.equal(panel.querySelector('strong').textContent, 'Catalog <title>');
      assert.equal(panel.querySelector('.polaris-metadata').textContent,
        verified ? 'Author: Returned author · Publication: 2026 · BIB: 9001' : 'Edition: Second edition · BIB: 9001');
      assert.equal(panel.querySelector('.form-actions').previousElementSibling.textContent, verified
        ? 'Confirming records the Already own decision and moves this request to Pending hold. ASAP will try to place the hold automatically.'
        : 'Confirming records the Already own decision and closes this request without placing a hold.');
      const confirm = t.button(verified ? 'Confirm and move to Pending hold' : 'Confirm and close without a hold');
      assert.equal(document.activeElement, confirm);
      const description = document.getElementById(confirm.getAttribute('aria-describedby'));
      assert.match(description.textContent, /Catalog <title>.*BIB: 9001/);
      assert.match(description.textContent, verified ? /Returned author.*2026/ : /Second edition/);
      let commit;
      t.setMutation(() => new Promise(resolve => { commit = resolve; }));
      confirm.click(); confirm.click(); await settle();
      assert.deepEqual(t.posts().map(call => call.init.body), [{ version: 'v1', action: 'alreadyOwn', bibid: 9001, staffSelectedBibId: 9001 }]);
      commit({ committed: true, request: { ...source, bibid: 9001, bibidStaffVerified: true, autohold: verified,
        version: 'v2', status: verified ? 'pending_hold' : 'closed' } });
      await settle();
      assert.equal(t.input('Notes').value, 'Draft before checking');
      assert.match(t.root.querySelector('.bib-link-outcome').textContent, /Other request edits remain unsaved/);
    } finally { t.dispose(); }
  });

  for (const change of ['new lookup', 'different request', 'BIB draft', 'signed out', 'new version', 'changed during lookup']) await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid: 9001 });
    try {
      let finish;
      t.setExact(() => new Promise(resolve => { finish = resolve; }));
      t.button('Already own').click();
      const old = t.root.querySelector('.action-choice');
      if (change === 'new lookup') {
        t.button('Cancel').click();
        t.setExact(() => { throw failure(404, 'bib_not_found'); });
        t.button('Already own').click(); await settle();
      } else if (change === 'different request') await t.show({ ...source, id: '92', bibid: 9002 });
      else if (change === 'BIB draft') t.change('BIB ID', '9002');
      else if (change === 'signed out') t.controller.signedOut();
      finish({ requestId: '91', libraryOrgId: 2, version: change === 'new version' ? 'v2' : 'v1',
        bibId: 9001, title: 'Obsolete catalog result',
        queueActions: change === 'changed during lookup' ? { useBib: { allowed: false, blockingReason: 'stale_version' } } : undefined });
      await settle();
      assert.doesNotMatch(t.root.textContent, /Obsolete catalog result/);
      assert.equal(t.root.querySelector('.action-choice [type=submit]'), null);
      if (change === 'new version' || change === 'changed during lookup') {
        assert.ok(t.button('Retry current request'));
        assert.equal(t.button('Save changes').disabled, true);
      }
      else assert.equal(old.isConnected, false);
      assert.equal(t.posts().length, 0);
    } finally { t.dispose(); }
  });

  for (const code of ['bib_not_found', 'notification_dependency_unavailable', 'stale_version']) await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.change('Author', 'Draft author'); t.button('Already own').click(); t.apply();
      let count = 0;
      t.setMutation(body => {
        if (!count++) {
          if (code === 'stale_version') t.setCurrent({ ...source, version: 'v2', notes: 'Server note' });
          throw failure(code === 'stale_version' ? 409 : code === 'bib_not_found' ? 400 : 503, code);
        }
        return { committed: true, request: { ...source, version: 'v3', status: 'pending_hold', bibid: 9001, bibidStaffVerified: true } };
      });
      t.final().click(); await settle();
      assert.equal(t.input('Author').value, 'Draft author');
      assert.equal(t.input('BIB ID').value, '9001');
      assert.equal(t.root.querySelector('.bib-link-panel').hidden, false);
      assert.match(t.root.querySelector('.bib-link-status, [id$="-bib-link-status"]').textContent, new RegExp(code));
      assert.doesNotMatch(t.root.querySelector('.request-activity').textContent, /Already own action saved/);
      if (code === 'stale_version') assert.equal(t.input('Notes').value, 'Server note', 'Unedited fields use the fresh snapshot');
      t.final().click(); await settle();
      assert.equal(t.posts().length, 2);
      assert.equal(t.posts()[1].init.body.version, code === 'stale_version' ? 'v2' : 'v1');
      assert.match(t.root.querySelector('.bib-link-outcome').textContent, /saved/);
    } finally { t.dispose(); }
  });

  for (const failedRefresh of [false, true]) await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.change('Title', 'Draft title during duplicate recovery'); t.change('Notes', 'Draft note during duplicate recovery');
      t.button('Already own').click(); t.apply();
      t.setMutation(() => {
        t.failDetail(failedRefresh);
        throw Object.assign(failure(409, 'duplicate_open_request'), { response: { code: 'duplicate_open_request',
          duplicate: { id: '99', title: 'Other saved request', status: 'pending_hold', bibid: 9001 } } });
      });
      t.final().click(); await settle();
      assert.equal(t.posts().length, 1);
      assert.equal(t.input('Title').value, 'Draft title during duplicate recovery');
      assert.equal(t.input('Notes').value, 'Draft note during duplicate recovery');
      assert.equal(t.input('BIB ID').value, '9001');
      assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
      if (failedRefresh) {
        assert.equal(t.final().textContent, 'Reload current request');
        assert.match(t.root.querySelector('[id$="-bib-link-status"]').textContent, /not saved.*could not refresh/);
        t.failDetail(false); t.final().click(); await settle();
        assert.equal(t.posts().length, 1, 'Duplicate recovery reload cannot repeat the rejected action');
        assert.equal(t.input('Notes').value, 'Draft note during duplicate recovery');
      } else {
        assert.ok(t.root.querySelector('.duplicate-recovery'));
        assert.match(t.root.querySelector('[id$="-bib-link-status"]').textContent, /not saved/);
        t.button('Close current request as duplicate').click(); await settle();
        assert.equal(t.posts().length, 1, 'A duplicate close cannot silently consume unrelated drafts');
        t.button('Continue editing').click();
        assert.equal(t.root.querySelector('.duplicate-recovery'), null);
        assert.equal(document.activeElement, t.input('BIB ID'));
      }
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9002, bibidStaffVerified: true };
    const pending = { ...initial, version: 'v2', status: 'pending_hold',
      capabilities: { ...initial.capabilities, allowedActions: ['edit', 'closeDuplicate'] } };
    const t = await setup(ui, initial);
    try {
      const notes = 'Save this note separately after Already own';
      t.change('Notes', notes);
      t.setMutation(() => {
        t.setCurrent(pending);
        return { committed: true, request: pending };
      });
      t.button('Already own').click(); await settle();
      t.button('Confirm and move to Pending hold').click(); await settle();
      assert.equal(ui.get('#request-dialog-status').textContent, 'Pending hold');
      assert.equal(t.input('Notes').value, notes);

      t.apply();
      const duplicate = failure(409, 'duplicate_open_request');
      duplicate.response.duplicate = { id: '99', title: 'Other saved request', status: 'pending_hold', bibid: 9001 };
      t.setMutation(() => { throw duplicate; });
      t.button('Save changes').click(); await settle();
      assert.equal(t.posts()[1].init.body.bibid, 9001);
      assert.ok(t.root.querySelector('.duplicate-recovery'));
      t.button('Continue editing').click();

      assert.equal(t.input('Notes').value, notes);
      assert.equal(t.input('BIB ID').value, '9001');
      assert.equal(t.button('Save changes').disabled, false);
      assert.equal(t.posts().length, 2);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const initial = { ...source, bibid: 9002, bibidStaffVerified: true };
    const t = await setup(ui, initial);
    try {
      const verification = () => t.root.querySelector('.polaris-selection-context').textContent;
      t.apply();
      assert.match(verification(), /Polaris BIB 9001 verified/);

      t.setCurrent({ ...initial, bibid: 9003, version: 'v2' });
      t.setMutation(() => { throw failure(409, 'stale_version'); });
      t.button('Save changes').click(); await settle();
      assert.equal(t.input('BIB ID').value, '9003');
      assert.equal(t.input('Unsaved BIB ID').value, '9001');
      assert.equal(verification(), '');

      t.button('Discard draft for BIB ID').click();
      assert.equal(t.input('Unsaved BIB ID'), undefined);
      assert.equal(verification(), '');
    } finally { t.dispose(); }
  });

  for (const canceled of [false, true]) await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.change('Notes', 'Draft before manual reload'); t.button('Already own').click(); t.apply();
      t.setMutation(() => { t.failDetail(true); throw failure(503, 'unknown', 'Response not confirmed'); });
      t.final().click(); await settle(); t.failDetail(false);
      let release;
      t.setDetailRead(current => new Promise(resolve => { release = () => resolve(current); }));
      t.final().click(); await settle();
      assert.equal(t.input('Notes').disabled, false);
      t.change('Notes', 'Latest note typed during manual reload');
      t.change('Title', 'Latest title typed during manual reload');
      if (canceled) t.root.dispatchEvent(new ui.dom.window.Event('cancel', { cancelable: true }));
      release(); await settle();
      assert.equal(t.posts().length, 1);
      assert.equal(t.input('Notes').value, 'Latest note typed during manual reload');
      assert.equal(t.input('Title').value, 'Latest title typed during manual reload');
      assert.equal(t.input('BIB ID').value, '9001');
      assert.equal(t.root.querySelector('.bib-link-panel').hidden, canceled, 'A late reload cannot reopen canceled linking');
      assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui, { ...source, autohold: false });
    try {
      t.button('Already own').click(); t.apply();
      assert.equal(t.final().textContent.trim(), 'Save Bib ID and close without hold');
      t.setMutation(() => ({ committed: true, request: { ...source, autohold: false, bibid: 9001, bibidStaffVerified: true, status: 'closed', version: 'v2' } }));
      t.final().click(); await settle();
      assert.equal(Object.hasOwn(t.posts()[0].init.body, 'autohold'), false);
      assert.match(t.root.querySelector('.bib-link-outcome').textContent, /Closed/);
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui, { ...source, bibid: 9001, bibidStaffVerified: true });
    try {
      t.setMutation(() => { throw failure(400, 'bib_not_found', 'The saved BIB is no longer valid.'); });
      t.button('Already own').click(); await settle();
      const confirmation = t.root.querySelector('.action-choice');
      assert.ok(confirmation, 'A saved verified BIB retains the Already own confirmation.');
      assert.equal(t.posts().length, 0, 'Opening confirmation does not mutate.');
      confirmation.querySelector('button[type="submit"]').click(); await settle();
      assert.equal(t.posts().length, 1, 'Explicit approval dispatches the established action.');
      assert.equal(t.root.querySelector('.bib-link-panel').hidden, false, 'A rejected saved BIB offers the same inline recovery');
      assert.match(t.root.querySelector('[id$="-bib-link-status"]').textContent, /saved BIB is no longer valid/);
      assert.equal(document.activeElement, t.button('Search Polaris catalog'));
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.change('Notes', 'Keep this draft'); t.button('Already own').click(); t.apply();
      const old = t.lookups.at(-1);
      t.change('BIB ID', '9002');
      assert.match(t.root.querySelector('[id$="-bib-link-status"]').textContent, /BIB changed/);
      t.final().click(); await settle();
      assert.equal(t.posts().length, 0, 'Changing a verified BIB revokes its selection');
      old.onError('Lookup failed; try again');
      assert.match(t.root.querySelector('[id$="-bib-link-status"]').textContent, /Lookup failed/);
      t.root.dispatchEvent(new ui.dom.window.Event('cancel', { cancelable: true })); await settle();
      assert.equal(t.root.open, true); assert.equal(t.root.querySelector('.bib-link-panel').hidden, true);
      assert.equal(document.activeElement, t.button('Already own'));
      assert.equal(t.input('Notes').value, 'Keep this draft'); assert.equal(t.posts().length, 0);
      await t.show({ ...source, id: '92', title: 'Other request' });
      old.apply({ bibId: 123 }, { bibId: 123 });
      assert.equal(t.input('BIB ID').value, '', 'A stale callback cannot update the replacement request');
    } finally { t.dispose(); }
  });

  await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.change('Notes', 'Draft survives unknown response'); t.button('Already own').click(); t.apply();
      t.setMutation(() => { t.failDetail(true); throw failure(503, 'unknown', 'Acknowledgement lost'); });
      t.final().click(); await settle();
      assert.equal(t.final().textContent, 'Reload current request');
      assert.equal(t.input('Notes').value, 'Draft survives unknown response');
      t.button('Cancel linking').click(); t.button('Already own').click();
      assert.equal(t.root.querySelector('.bib-link-panel').hidden, false, 'Recovery remains reachable after cancel/reopen');
      assert.equal(t.final().textContent, 'Reload current request');
      t.failDetail(false);
      t.setCurrent({ ...source, version: 'v2', bibid: 9001, bibidStaffVerified: true, status: 'pending_hold' });
      t.final().click(); await settle();
      assert.equal(t.posts().length, 1, 'Recovery reads current state instead of repeating the write');
      assert.equal(t.input('Notes').value, 'Draft survives unknown response');
      assert.equal(ui.get('#request-dialog-status').textContent, 'Pending hold');
    } finally { t.dispose(); }
  });
  for (const perturb of ['lookup error', 'selection', 'BIB input', 'identifier input', 'editor revert']) await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.button('Already own').click(); t.apply();
      t.setMutation(() => { t.failDetail(true); throw failure(503, 'unknown', 'Uncertain action'); });
      t.final().click(); await settle();
      assert.equal(t.final().textContent, 'Reload current request');
      if (perturb === 'lookup error') t.lookups.at(-1).onError('Later catalog lookup failed');
      if (perturb === 'selection') t.apply();
      if (perturb === 'BIB input') t.change('BIB ID', '9002');
      if (perturb === 'identifier input') t.change('Identifier', 'UNSAVED-ID');
      if (perturb === 'editor revert') {
        t.button('Revert changes').click(); await settle();
        assert.equal(t.controller.isDirty(), false);
        const outcome = t.root.querySelector('.bib-link-outcome');
        assert.equal(outcome.getAttribute('role'), 'alert');
        assert.match(outcome.textContent, /The request outcome could not be confirmed\. Reload before trying again\./);
        assert.doesNotMatch(outcome.textContent, /Other request edits remain unsaved/);
        t.button('Already own').click();
      }
      const readsBeforeReload = t.calls.filter(call => !call.init.method && call.path.includes('/title-requests/')).length;
      t.failDetail(false);
      t.final().click(); await settle();
      assert.equal(t.posts().length, 1, `${perturb}: Reload must never repeat the uncertain workflow action`);
      assert.equal(t.calls.filter(call => !call.init.method && call.path.includes('/title-requests/')).length, readsBeforeReload + 1,
        `${perturb}: Reload must read authoritative request details`);
      assert.equal(ui.get('#request-dialog-status').textContent, 'Suggestion');
      assert.equal(t.final().textContent.trim(), 'Save Bib ID and move to Pending hold', 'Only a successful authoritative read releases the recovery gate');
      assert.equal(document.activeElement, t.button('Search Polaris catalog'), 'Reload keeps focus in the restored linking panel');
    } finally { t.dispose(); }
  });
  await fixture(async ui => {
    const t = await setup(ui);
    try {
      t.change('Notes', 'Keep draft when committed detail is unavailable'); t.button('Already own').click(); t.apply();
      t.setMutation(() => {
        t.failDetail(true);
        return { committed: true, request: null, refreshUnavailable: true, finalStatus: 'pending_hold' };
      });
      t.final().click(); await settle();
      assert.equal(t.final().textContent, 'Reload current request');
      assert.equal(t.input('Notes').value, 'Keep draft when committed detail is unavailable');
      t.root.querySelector('.edit-form').dispatchEvent(new ui.dom.window.Event('submit', { bubbles: true, cancelable: true })); await settle();
      assert.equal(t.posts().length, 1, 'Other edits wait for an authoritative refresh after a committed response without details');
      t.failDetail(false);
      t.setCurrent({ ...source, version: 'v2', bibid: 9001, bibidStaffVerified: true, status: 'pending_hold' });
      const reload = t.final();
      reload.focus(); reload.click(); await settle();
      assert.equal(t.input('Notes').value, 'Keep draft when committed detail is unavailable');
      assert.equal(ui.get('#request-dialog-status').textContent, 'Pending hold');
      assert.equal(t.root.open, true);
      assert.equal(document.activeElement.id, 'close-request', 'Focus stays in the open dialog after reload');
      assert.equal(t.posts().length, 1, 'Reload never resubmits the committed Already own action');
    } finally { t.dispose(); }
  });
  console.log('Already own linking: missing/invalid BIB, atomic action, drafts, errors, conflicts, retry, cancellation and stale context passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
