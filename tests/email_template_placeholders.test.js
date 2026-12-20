const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

(async () => {
  const frontend = path.join(__dirname, '..', 'src', 'Asap.Web', 'Frontend');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'asap-placeholder-'));
  fs.copyFileSync(path.join(frontend, 'staff', 'js', 'email-template-placeholders.js'), path.join(temporary, 'helper.mjs'));
  fs.copyFileSync(path.join(frontend, 'staff', 'js', 'placeholder-editing.js'), path.join(temporary, 'placeholder-editing.js'));
  fs.writeFileSync(path.join(temporary, 'package.json'), '{"type":"module"}');
  const dom = new JSDOM(fs.readFileSync(path.join(frontend, 'staff', 'index.html'), 'utf8'));
  try {
    global.window = dom.window;
    global.document = dom.window.document;
    const { PLACEHOLDERS, supportedPlaceholderKeys: supported, exampleTemplateText: example, createEmailTemplatePlaceholders } =
      await import(pathToFileURL(path.join(temporary, 'helper.mjs')).href);
    const keys = ['name', 'title', 'author', 'format', 'barcode', 'firstName', 'lastName'];
    const rejectionKeys = [...keys, 'libraryName', 'requestId', 'submissionDate', 'patronPortalUrl'];
    const holdKeys = [...rejectionKeys, 'maskedBarcode', 'pickupLocation'];
    const purchase = [...rejectionKeys, 'maskedBarcode', 'autoHold', 'preferredPickupLocation'];
    const owned = [...rejectionKeys, 'identifier'];
    const catalog = { suggestion_submitted: [...purchase, 'identifier', 'publication'], purchase_approved: purchase,
      already_owned_pending: owned, already_owned_closed: owned, rejected: rejectionKeys, hold_placed: holdKeys };
    const supportedPlaceholderKeys = (key, usage) => supported(key, usage, catalog);
    const exampleTemplateText = (text, key, usage) => example(text, key, usage, catalog);
    assert.deepEqual(PLACEHOLDERS.map(item => item.key), [...holdKeys, 'autoHold', 'preferredPickupLocation', 'identifier', 'publication']);
    for (const key of Object.keys(catalog)) {
      assert.deepEqual(supportedPlaceholderKeys(key, 'builtin'), catalog[key]);
      assert.deepEqual(supportedPlaceholderKeys(key, 'additional'), []);
    }
    assert.deepEqual(supportedPlaceholderKeys('suggestion_submitted'), [], 'A key alone cannot establish sending usage.');
    assert.deepEqual(supportedPlaceholderKeys('rejection:timeout', 'additional'), rejectionKeys);
    assert.deepEqual(supportedPlaceholderKeys('hold_placed', 'builtin'), holdKeys);
    assert.deepEqual(supportedPlaceholderKeys('hold_placed', 'additional'), []);
    assert.deepEqual(supportedPlaceholderKeys('unknown', 'additional'), []);
    assert.equal(exampleTemplateText('{{name}}\n{{title}} {{unknown}} {{Title}}', 'suggestion_submitted', 'builtin'),
      'Alex Reader\nExample title {{unknown}} {{Title}}');
    assert.equal(exampleTemplateText('{{name}} {{title}}', 'rejection:timeout', 'additional'), 'Alex Reader Example title');
    assert.equal(exampleTemplateText('{{libraryName}} #{{requestId}} {{submissionDate}} {{patronPortalUrl}}', 'rejected', 'builtin'),
      'Library Two #9007199254740993 November 5, 2026 https://example.org/patron/?libraryOrgId=2');
    assert.equal(exampleTemplateText('{{title}} {{pickupLocation}} {{maskedBarcode}}', 'hold_placed', 'builtin'),
      'Example title North Branch ••••0000');
    assert.equal(exampleTemplateText('{{pickupLocation}} {{maskedBarcode}}', 'rejected', 'builtin'),
      '{{pickupLocation}} {{maskedBarcode}}');
    assert.equal(exampleTemplateText('{{autoHold}} {{preferredPickupLocation}} {{identifier}} {{publication}} {{pickupLocation}}',
      'suggestion_submitted', 'builtin'), 'Yes South Branch 012345678X Coming soon {{pickupLocation}}');
    const root = document.getElementById('settings-view');
    const panel = document.getElementById('settings-templates');
    root.hidden = false;
    document.getElementById('workspace').hidden = false;
    document.getElementById('settings-form').hidden = false;
    panel.hidden = false;
    let generation = 0, scope = 'system', actor = '1', active = true, inputCount = 0;
    const context = () => `${generation}/${scope}/${actor}`;
    const helper = createEmailTemplatePlaceholders({ root, panel,
      listen: (target, name, callback, capture) => target.addEventListener(name, callback, capture),
      captureContext: context, isContextCurrent: captured => captured === context(), isActive: () => active });
    panel.addEventListener('input', () => inputCount++);
    helper.populate(catalog);
    assert.equal(panel.querySelector('#template-placeholder-help'), null);
    assert.equal(panel.querySelectorAll('.settings-template[data-template-audience="patron"] [data-template-toggle][aria-expanded="false"]').length, 6);
    assert.equal(panel.querySelectorAll('.settings-template[data-template-audience="patron"] .settings-template-details[hidden]').length, 6);
    const owner = control => control.closest('.settings-template-card');
    const open = control => {
      const toggle = owner(control).querySelector('[data-template-toggle]');
      if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
    };
    const trigger = control => control.closest('.settings-template-field').querySelector('.template-placeholder-trigger');
    const popup = control => document.getElementById(trigger(control).getAttribute('aria-controls'));
    const pick = (control, key) => {
      trigger(control).click();
      const button = popup(control).querySelector(`[data-placeholder-key="${key}"]`);
      button.focus(); button.click();
    };
    const focus = (control, value, start, end = start) => {
      open(control);
      if (value !== undefined) control.value = value;
      control.focus(); control.setSelectionRange(start, end);
    };
    const subject = document.getElementById('email-submit-subject');
    const body = document.getElementById('email-purchase-approved-body');
    const before = [...document.getElementById('settings-form').elements]
      .filter(control => !control.closest('[data-settings-ignore="true"]')).map(control => [control.id, control.value]);
    open(subject); open(body);
    owner(subject).querySelector('[data-template-toggle]').click();
    assert.equal(owner(body).querySelector('[data-template-toggle]').getAttribute('aria-expanded'), 'true');
    assert.deepEqual([...document.getElementById('settings-form').elements]
      .filter(control => !control.closest('[data-settings-ignore="true"]')).map(control => [control.id, control.value]), before);
    assert.equal(inputCount, 0, 'Disclosure alone never mutates the settings draft.');
    focus(subject, 'É & one two!', 4, 7);
    pick(subject, 'title');
    assert.equal(subject.value, 'É & {{title}} two!');
    assert.equal(document.activeElement, subject);
    assert.equal(subject.selectionStart, 13);
    pick(subject, 'author');
    assert.equal(subject.value, 'É & {{title}}{{author}} two!');
    assert.equal(inputCount, 2);
    focus(body, 'First\nSecond & é', 6, 12);
    subject.dispatchEvent(new window.Event('select', { bubbles: true }));
    subject.dispatchEvent(new window.Event('keyup', { bubbles: true }));
    pick(body, 'name');
    assert.equal(body.value, 'First\n{{name}} & é', 'A contextual field owns insertion despite stale events elsewhere.');
    body.value = '<img src=x onerror=alert(1)>\n{{name}} {{unknown}}';
    body.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(owner(body).querySelector('.settings-template-preview-body').textContent,
      '<img src=x onerror=alert(1)>\nAlex Reader {{unknown}}');
    assert.equal(owner(body).querySelector('.settings-template-preview img'), null, 'Preview uses text, never HTML.');
    assert.doesNotMatch(owner(body).querySelector('[data-template-toggle]').textContent, /\{\{unknown\}\}/);
    focus(body, 'Native selected after', 7, 15);
    let nativeCalls = 0;
    document.execCommand = (command, ui, token) => {
      nativeCalls++;
      assert.equal(command, 'insertText');
      document.activeElement.setRangeText(token, document.activeElement.selectionStart, document.activeElement.selectionEnd, 'end');
      document.activeElement.dispatchEvent(new window.Event('input', { bubbles: true }));
      return true;
    };
    body.scrollTop = 22; body.scrollLeft = 3;
    const countBeforeNative = inputCount;
    pick(body, 'title');
    assert.equal(nativeCalls, 1);
    assert.equal(inputCount, countBeforeNative + 1, 'Native input is not dispatched twice.');
    assert.equal(body.value, 'Native {{title}} after');
    assert.equal(body.scrollTop, 22); assert.equal(body.scrollLeft, 3);
    focus(body, 'Native selected after', 7, 15);
    body.scrollTop = 988;
    trigger(body).focus(); trigger(body).click();
    const beforeBodyScroll = inputCount;
    body.scrollTop = 80;
    body.dispatchEvent(new window.Event('scroll'));
    assert.equal(trigger(body).getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, trigger(body));
    assert.equal(body.value, 'Native selected after');
    assert.equal(inputCount, beforeBodyScroll, 'Scrolling and dismissing leave the Body draft unchanged.');
    trigger(body).click();
    popup(body).querySelector('[data-placeholder-key="title"]').click();
    assert.equal(body.value, 'Native {{title}} after');
    assert.equal(body.scrollTop, 80, 'Reopening uses the current Body view after a scroll dismissed its picker.');
    focus(subject, 'Native selected after', 7, 15);
    subject.scrollLeft = 47;
    trigger(subject).focus();
    subject.scrollLeft = 0; // Chromium resets a single-line view after blur.
    trigger(subject).click();
    subject.dispatchEvent(new window.Event('scroll'));
    assert.equal(trigger(subject).getAttribute('aria-expanded'), 'true',
      'The queued blur scroll already matches the newly opened picker anchor.');
    popup(subject).querySelector('[data-placeholder-key="title"]').click();
    assert.equal(subject.value, 'Native {{title}} after');
    assert.equal(subject.scrollLeft, 47, 'The native edit starts in its owned pre-blur horizontal view.');
    focus(subject, 'Native selected after', 7, 15); subject.scrollLeft = 47; trigger(subject).focus();
    subject.scrollLeft = 0; // Retain the native single-line blur-reset setup.
    trigger(subject).click();
    const beforeSubjectScroll = inputCount;
    subject.scrollLeft = 100;
    subject.dispatchEvent(new window.Event('scroll'));
    assert.equal(trigger(subject).getAttribute('aria-expanded'), 'false');
    assert.equal(document.activeElement, trigger(subject));
    assert.equal(subject.value, 'Native selected after');
    assert.equal(inputCount, beforeSubjectScroll, 'A genuine Subject scroll only dismisses its picker.');
    trigger(subject).click();
    popup(subject).querySelector('[data-placeholder-key="title"]').click();
    assert.equal(subject.value, 'Native {{title}} after');
    assert.equal(subject.scrollLeft, 100, 'A genuine later Subject scroll retires its earlier pre-blur view.');
    focus(subject, 'Native selected after', 7, 15); subject.scrollLeft = 47; trigger(subject).focus();
    subject.scrollLeft = 0;
    helper.populate(catalog); open(subject);
    trigger(subject).click(); popup(subject).querySelector('[data-placeholder-key="title"]').click();
    assert.equal(subject.scrollLeft, 0, 'Accepted population retires an earlier pre-blur scroll snapshot.');
    delete document.execCommand;
    open(body);

    const sender = document.querySelector('#settings-templates [data-settings-target="settings-sender-heading"]');
    const scroller = document.getElementById('settings-scroll');
    const originalFrame = window.requestAnimationFrame;
    const revealFrames = [], reveals = [];
    const nearest = { block: 'nearest', inline: 'nearest' };
    for (const [control, name] of [[body, 'Body'], [subject, 'Subject'], [body.parentElement, 'Body field'], [trigger(body), 'Body trigger']]) {
      control.scrollIntoView = options => reveals.push({ name, ...options });
    }
    window.requestAnimationFrame = callback => revealFrames.push(callback);
    const flushReveals = () => revealFrames.splice(0).forEach(callback => callback());
    sender.focus();
    body.value = 'First\nSecond & é'; body.setSelectionRange(6, 12);
    body.scrollTop = 22; body.scrollLeft = 3;
    const inputsBeforeReveal = inputCount;
    body.focus();
    assert.deepEqual(reveals, [{ name: 'Body', ...nearest }], 'The focused Body uses native scrolling.');
    assert.deepEqual([body.selectionStart, body.selectionEnd, body.scrollTop, body.scrollLeft], [6, 12, 22, 3]);
    assert.equal(inputCount, inputsBeforeReveal, 'Revealing focus cannot dirty the draft.');
    flushReveals();
    assert.deepEqual(reveals, [{ name: 'Body', ...nearest }, { name: 'Body', ...nearest }],
      'The settled-focus frame rechecks the same editor.');
    sender.focus(); body.focus();
    const scrollsBeforeStaleScope = reveals.length;
    scope = 'retired-focus-scope';
    flushReveals();
    assert.equal(reveals.length, scrollsBeforeStaleScope, 'A queued reveal cannot scroll a replacement Settings context.');
    scope = 'system';
    sender.focus(); body.focus();
    const scrollsBeforeOpen = reveals.length;
    trigger(body).click();
    assert.equal(popup(body).contains(document.activeElement), true);
    assert.deepEqual(reveals.slice(scrollsBeforeOpen), [
      { name: 'Body field', ...nearest }, { name: 'Body trigger', ...nearest }
    ], 'Opening uses native scrolling for the field group and its trigger.');
    const scrollsBeforeReturn = reveals.length;
    popup(body).querySelector('[data-placeholder-key="title"]').click();
    assert.equal(document.activeElement, body);
    assert.equal(body.value, 'First\n{{title}} & é');
    flushReveals();
    assert.equal(reveals.length, scrollsBeforeReturn,
      'Focus away into the picker and insertion back into the same Body retire every older queued reveal.');
    assert.deepEqual([body.scrollTop, body.scrollLeft], [22, 3], 'Insertion preserves both editor scroll offsets.');
    assert.equal(inputCount, inputsBeforeReveal + 1, 'Only insertion edits the draft during focus restoration.');
    sender.focus(); body.focus();
    const scrollsBeforePopulation = reveals.length;
    helper.populate(catalog); open(body);
    flushReveals();
    assert.equal(reveals.length, scrollsBeforePopulation, 'Population retires an earlier reveal even if the same editor opens again.');
    focus(subject, 'Long single-line Subject draft', 6);
    flushReveals();
    const beforeSubjectInput = reveals.length;
    subject.dispatchEvent(new window.Event('input', { bubbles: true }));
    flushReveals();
    assert.deepEqual(reveals.slice(beforeSubjectInput), [{ name: 'Subject', ...nearest }]);
    trigger(body).focus(); trigger(body).click();
    const scrollsBeforeQueuedEvent = reveals.length;
    window.dispatchEvent(new window.Event('scroll'));
    scroller.dispatchEvent(new window.Event('scroll'));
    assert.equal(trigger(body).getAttribute('aria-expanded'), 'true', 'Queued scroll events at the anchor position keep the picker open.');
    popup(body).querySelector('[data-placeholder-key="title"]').click(); flushReveals();
    assert.equal(reveals.length, scrollsBeforeQueuedEvent, 'Direct picker insertion preserves the Settings view.');
    for (const control of [body, subject, body.parentElement, trigger(body)]) delete control.scrollIntoView;
    window.requestAnimationFrame = originalFrame;

    for (const failure of ['unrelated', 'outside', 'blur', 'window-blur', 'readOnly', 'disabled', 'fieldset', 'hidden',
      'scope', 'actor', 'generation', 'inactive', 'value', 'collapse', 'refresh']) {
      body.readOnly = false; body.disabled = false; body.closest('fieldset').disabled = false;
      body.closest('.settings-template-field').hidden = false; active = true;
      focus(body, 'Unchanged', 0);
      trigger(body).click();
      const staleButton = popup(body).querySelector('[data-placeholder-key="title"]');
      staleButton.focus();
      if (failure === 'unrelated') sender.focus();
      if (failure === 'outside') document.getElementById('request-search').focus();
      if (failure === 'blur') { staleButton.blur(); staleButton.focus(); }
      if (failure === 'window-blur') window.dispatchEvent(new window.Event('blur'));
      if (failure === 'readOnly') body.readOnly = true;
      if (failure === 'disabled') body.disabled = true;
      if (failure === 'fieldset') body.closest('fieldset').disabled = true;
      if (failure === 'hidden') body.closest('.settings-template-field').hidden = true;
      if (failure === 'scope') scope = '2';
      if (failure === 'actor') actor = '2';
      if (failure === 'generation') generation++;
      if (failure === 'inactive') active = false;
      if (failure === 'value') body.value = 'Changed elsewhere';
      if (failure === 'collapse') owner(body).querySelector('[data-template-toggle]').click();
      if (failure === 'refresh') helper.refresh();
      staleButton.click();
      assert.equal(body.value, failure === 'value' ? 'Changed elsewhere' : 'Unchanged', `${failure} prevents stale insertion.`);
    }
    body.closest('.settings-template-field').hidden = false;
    body.closest('fieldset').disabled = false; body.disabled = false; active = true;
    focus(body, 'Escape', 0);
    trigger(body).click();
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(document.activeElement, trigger(body));
    assert.equal(trigger(body).getAttribute('aria-expanded'), 'false');
    for (const outside of [window, document, scroller, panel, body]) {
      focus(body, 'Scroll keeps this draft', 7);
      const inputsBeforeScroll = inputCount;
      trigger(body).click();
      const option = popup(body).querySelector('[data-placeholder-key="title"]');
      option.focus();
      for (const inside of [popup(body), option.querySelector('small')]) {
        inside.dispatchEvent(new window.Event('scroll'));
        assert.equal(trigger(body).getAttribute('aria-expanded'), 'true', 'Scrolling the picker options keeps it open.');
        assert.equal(document.activeElement, option);
      }
      if (outside === window || outside === document) window.scrollY++;
      if (outside === scroller) scroller.scrollTop++;
      if (outside === body) body.scrollTop++;
      outside.dispatchEvent(new window.Event('scroll'));
      assert.equal(trigger(body).getAttribute('aria-expanded'), 'false', 'Later page/editor/ancestor scroll dismisses the anchored picker.');
      assert.equal(popup(body).hidden, true);
      assert.equal(document.activeElement, trigger(body), 'Dismissal returns focus without changing the remembered editor.');
      assert.equal(body.value, 'Scroll keeps this draft');
      assert.equal(inputCount, inputsBeforeScroll, 'Scrolling and dismissing cannot dirty or insert into the draft.');
      option.click();
      assert.equal(body.value, 'Scroll keeps this draft', 'A dismissed option cannot activate its retired selection.');
    }
    const hold = document.getElementById('email-hold-subject');
    helper.populate(catalog);
    focus(hold, 'Hold ', 5);
    assert.equal(trigger(hold).disabled, false);
    assert.doesNotMatch(owner(hold).querySelector('.settings-template-preview-note').textContent, /Editing preview only/);
    pick(hold, 'maskedBarcode');
    assert.equal(hold.value, 'Hold {{maskedBarcode}}');
    assert.equal(owner(hold).querySelector('.settings-template-preview-subject').textContent, 'Hold ••••0000');
    open(subject);
    subject.value = ''; body.value = '';
    owner(subject).querySelector('[data-template-toggle]').click();
    assert.throws(() => helper.validate([{ templateKey: 'suggestion_submitted', subject: '', body: '' }], true), /Subject is required/);
    assert.equal(document.activeElement, subject);
    assert.equal(subject.getAttribute('aria-invalid'), 'true');
    assert.equal(owner(subject).querySelector('.settings-template-details').hidden, false);
    assert.doesNotThrow(() => helper.validate([], true), 'Untouched blank templates are not proposed operations.');
    assert.doesNotThrow(() => helper.validate([{ templateKey: 'suggestion_submitted', subject: '', body: '' }], false),
      'Explicit blank lineage overrides retain their runtime fallback contract.');
    owner(subject).querySelector('[data-template-toggle]').click();
    subject.required = true;
    subject.checkValidity();
    assert.equal(owner(subject).querySelector('.settings-template-details').hidden, false, 'Native invalid also reveals its mounted field.');
    subject.required = false;
    const senderInvalid = new window.Event('invalid', { cancelable: true });
    document.getElementById('email-from-address').dispatchEvent(senderInvalid);
    assert.equal(senderInvalid.defaultPrevented, false, 'Sender validation keeps its native error/focus behavior.');
    let retiredNotices = 0;
    helper.showError(subject, 'Scoped Subject error');
    helper.ownValidationNotice(subject, 'Scoped Subject error', () => retiredNotices++);
    helper.showError(body, 'Another card error');
    body.value = 'Correcting another card';
    body.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(retiredNotices, 0, 'Another card cannot retire the owned Subject notice.');
    scope = 'replacement-scope';
    helper.refresh();
    assert.equal(retiredNotices, 1, 'A retired Settings context releases its own validation notice.');
    subject.value = 'Late old-context edit';
    subject.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(retiredNotices, 1, 'A late edit cannot clear another notice after its owner retires.');
    helper.showError(subject, 'Population Subject error');
    helper.ownValidationNotice(subject, 'Population Subject error', () => retiredNotices++);
    helper.populate({ suggestion_submitted: ['title'], purchase_approved: ['title'] });
    assert.equal(retiredNotices, 2, 'Accepted population retires the matching notice once.');
    assert.equal(subject.hasAttribute('aria-invalid'), false, 'Accepted populations clear prior validation state.');
    open(subject);
    trigger(subject).click();
    assert.deepEqual([...popup(subject).querySelectorAll('[data-placeholder-key]')].map(node => node.dataset.placeholderKey), ['title']);
    for (const control of [subject, body]) {
      open(control);
      if (trigger(control).getAttribute('aria-expanded') !== 'true') trigger(control).click();
      assert.equal(popup(control).querySelector('details, summary, dl'), null);
      assert.doesNotMatch(popup(control).textContent, /What (each placeholder|this) means/);
      const button = popup(control).querySelector('[data-placeholder-key="title"]');
      assert.equal(button.getAttribute('aria-label'), 'Insert Requested title — {{title}}');
      assert.equal(button.querySelector('span').textContent, 'Requested title');
      assert.equal(button.querySelector('code').textContent, '{{title}}');
      const description = document.getElementById(button.getAttribute('aria-describedby'));
      assert.equal(button.contains(description), true);
      assert.equal(description.textContent, 'Requested title. Example: Example title');
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    console.log('Email accordion, safe previews, contextual capabilities, native insertion, stale ownership and collapsed validation passed');
  } finally {
    dom.window.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exit(1); });
