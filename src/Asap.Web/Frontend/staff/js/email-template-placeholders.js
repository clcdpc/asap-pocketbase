import { insertPlaceholderText } from './placeholder-editing.js';

// Patron-renderer contexts use these seven case-sensitive tokens. Named
// rejection templates also serve timeout mail, whose shared capability is title.
// Hold placement currently uses fixed content, not the configured hold template.
export const PLACEHOLDERS = [
  { key: 'name', name: 'Patron name', description: 'Patron’s full name; Library Patron when unavailable.', example: 'Alex Reader' },
  { key: 'title', name: 'Requested title', description: 'Requested title.', example: 'Example title' },
  { key: 'author', name: 'Author or creator', description: 'Request author or creator; may be blank.', example: 'Example creator' },
  { key: 'format', name: 'Material format', description: 'Requested material-format label.', example: 'Video Game' },
  { key: 'barcode', name: 'Library card barcode', description: 'Library-card barcode; use only when needed.', example: '00000000000000' },
  { key: 'firstName', name: 'Patron first name', description: 'Patron’s first name, when available.', example: 'Alex' },
  { key: 'lastName', name: 'Patron last name', description: 'Patron’s last name, when available.', example: 'Reader' }
];
const PATRON_CONTEXTS = new Set(['suggestion_submitted', 'purchase_approved', 'already_owned', 'rejected']);
const EVENTS = {
  suggestion_submitted: 'Sent when a suggestion is received',
  purchase_approved: 'Sent when a purchase is approved',
  already_owned: 'Sent when a suggested title is already owned',
  hold_placed: 'Configured text for editing',
  rejected: 'Sent when a suggestion is rejected'
};
let nextCardId = 0;

function duplicateLabelGroups(labels) {
  const groups = new Map();
  for (const [index, label] of labels.entries()) {
    const key = label.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(index);
  }
  return [...groups.values()].filter(group => group.length > 1);
}

export function templateLabelSuffixes(templates) {
  const names = templates.map(template => template.name);
  const identities = templates.map(({ identity }) => identity ? ` (${identity})` : '');
  const subjects = templates.map(({ subject = '' }) => {
    const text = subject.trim().replace(/\s+/g, ' ');
    return text.length > 48 ? `${text.slice(0, 47)}…` : text;
  });
  const suffixes = names.map(() => '');
  for (const group of duplicateLabelGroups(names)) {
    const excerpts = new Set(group.map(index => subjects[index]));
    const distinctSubjects = excerpts.size === group.length && !excerpts.has('');
    for (const index of group) {
      if (identities[index]) suffixes[index] = distinctSubjects ? ` (${subjects[index]})` : identities[index];
    }
  }
  const collisions = () => duplicateLabelGroups(names.map((name, index) => name + suffixes[index]));
  for (const group of collisions()) {
    for (const index of group) suffixes[index] = identities[index];
  }
  // Literal names can also match ID labels. Unique trailing identities distinguish the full collection.
  return collisions().length ? identities : suffixes;
}

export function supportedPlaceholderKeys(templateKey, usage, staffDefinitions = []) {
  const staffTemplate = staffDefinitions.find(item => item?.templateKey === templateKey);
  if (usage === 'builtin' && staffTemplate) return (staffTemplate.placeholders || []).map(item => item.key);
  if (usage === 'builtin' && PATRON_CONTEXTS.has(templateKey)) return PLACEHOLDERS.map(item => item.key);
  if (usage === 'additional' && /^rejection:/i.test(templateKey || '')) return ['title'];
  return [];
}

export function exampleTemplateText(text, templateKey, usage, advertised = PLACEHOLDERS.map(item => item.key), staffDefinitions = []) {
  const definition = staffDefinitions.find(item => item?.templateKey === templateKey);
  const available = definition
    ? new Set((definition.placeholders || []).map(item => item.key))
    : new Set(advertised);
  const supported = new Set(supportedPlaceholderKeys(templateKey, usage, staffDefinitions).filter(key => available.has(key)));
  const examples = new Map([
    ...PLACEHOLDERS.map(item => [item.key, item.example]),
    ...(definition?.placeholders || []).map(item => [item.key, item.example])
  ]);
  return String(text ?? '').replace(/{{(\w+)}}/g, (token, key) => supported.has(key) ? examples.get(key) : token);
}

export function createEmailTemplatePlaceholders({ root, panel, listen, captureContext, isContextCurrent, isActive, renderEmail,
  onReveal = () => {}, onValidationError = () => {} }) {
  const document = root.ownerDocument;
  const view = document.defaultView;
  const scroller = root.querySelector('#settings-scroll');
  const cards = new WeakMap();
  let advertised = [];
  let staffDefinitions = new Map();
  let opened = null;
  let validationNotice = null;
  let focusSequence = 0, restoringEditorFocus = false;
  let nextDraftNumber = 0;
  const status = make('span', 'sr-only');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  panel.append(status);

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function identity(owner) {
    const additional = owner.matches('.settings-template-row');
    const key = owner.dataset.templateKey || '';
    const name = additional ? owner.querySelector('.template-display-name')?.value.trim() || 'New template'
      : owner.querySelector('legend')?.textContent.trim() || key;
    return { key, name, usage: additional ? 'additional' : 'builtin', audience: owner.dataset.templateAudience || '', kind: owner.dataset.templateKind || '',
      id: owner.dataset.templateUiId || key };
  }

  function definitionFor(card) {
    return staffDefinitions.get(identity(card.owner).key) || null;
  }

  function placeholderItems(card) {
    return definitionFor(card)?.placeholders || PLACEHOLDERS;
  }

  function editable(entry) {
    const { control, card } = entry;
    if (!isActive() || !root.isConnected || !control.isConnected || !panel.contains(card.owner) ||
        !card.owner.contains(control) || control.disabled || control.readOnly || control.matches(':disabled') ||
        control.closest('[hidden], [inert]') || root.querySelector('#settings-form')?.inert) return false;
    for (let ancestor = control; ancestor; ancestor = ancestor.parentElement) {
      const style = view.getComputedStyle(ancestor);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    return true;
  }

  function supported(card) {
    const target = identity(card.owner);
    const definition = staffDefinitions.get(target.key);
    const available = definition
      ? new Set((definition.placeholders || []).map(item => item.key))
      : new Set(advertised);
    return supportedPlaceholderKeys(target.key, target.usage, [...staffDefinitions.values()]).filter(key => available.has(key));
  }

  function clear() {
    const prior = opened;
    opened = null;
    status.textContent = '';
    if (!prior) return;
    prior.entry.trigger.setAttribute('aria-expanded', 'false');
    const popup = prior.entry.popup;
    if (popup.hidePopover && popup.isConnected && popup.matches(':popover-open')) popup.hidePopover();
    else if (!popup.showPopover) popup.hidden = true;
  }

  function retireValidationNotice() {
    const notice = validationNotice;
    validationNotice = null;
    notice?.clear();
  }

  function revealFocusedControl(control, context, sequence) {
    if (restoringEditorFocus || sequence !== focusSequence || !isContextCurrent(context) || !isActive() ||
        document.activeElement !== control || !root.isConnected || !control.isConnected ||
        !panel.contains(control) || control.closest('[hidden], [inert]') ||
        root.querySelector('#settings-form')?.inert || control.disabled || control.matches(':disabled')) return;
    control.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function setExpanded(card, expanded) {
    if (!expanded && opened?.entry.card === card) clear();
    card.toggle.setAttribute('aria-expanded', String(expanded));
    card.details.hidden = !expanded;
    refreshCard(card);
  }

  function effectiveText(card, role) {
    const control = card.owner.querySelector(`[data-template-field="${role}"]`);
    if (!control.value.trim() && identity(card.owner).audience !== 'staff') {
      return card.owner.dataset[role === 'subject' ? 'templateInheritedSubject' : 'templateInheritedBody'] ?? control.value;
    }
    return control.value;
  }

  function refreshNameQualifiers() {
    const shown = [...panel.querySelectorAll('fieldset.settings-template, .settings-template-row')]
      .map(owner => cards.get(owner)).filter(Boolean);
    const suffixes = templateLabelSuffixes(shown.map(card => {
      const id = card.owner.dataset.templateSourceId || card.owner.dataset.templateId;
      const identity = card.owner.matches('.settings-template-row')
        ? id ? `Template ${id}` : `New template ${card.draftNumber}`
        : null;
      return { name: card.titleText.textContent, subject: effectiveText(card, 'subject'), identity };
    }));
    for (const [index, card] of shown.entries()) {
      const text = suffixes[index];
      const current = card.title.querySelector('[data-template-name-qualifier]');
      if (!text) {
        current?.remove();
      } else if (!current) {
        const label = make('span', '', text);
        label.dataset.templateNameQualifier = '';
        card.titleText.after(label);
      } else if (current.textContent !== text) {
        current.textContent = text;
      }
    }
  }

  function refreshCard(card) {
    refreshCardError(card);
    const target = identity(card.owner);
    card.titleText.textContent = target.name;
    card.ownership.textContent = captureContext()?.scope === 'system' ? ' · System template'
      : target.kind === 'custom' ? ' · Library template' : ' · Inherited template';
    card.event.textContent = target.usage === 'builtin' ? definitionFor(card)?.whenSent || EVENTS[target.key] || '' : '';
    card.event.hidden = !card.event.textContent;
    const subject = effectiveText(card, 'subject');
    const body = effectiveText(card, 'body');
    const excerpt = value => {
      const text = value.replace(/\s+/g, ' ').trim() || '(blank)';
      return text.length > 120 ? `${text.slice(0, 119)}…` : text;
    };
    card.subjectExcerpt.textContent = `Subject: ${excerpt(subject)}`;
    card.previewSubject.textContent = exampleTemplateText(subject, target.key, target.usage, advertised, [...staffDefinitions.values()]);
    const exampleBody = target.usage === 'builtin' && target.key !== 'hold_placed' ? body.replaceAll('\\n', '\n') : body;
    card.previewBody.textContent = exampleTemplateText(exampleBody, target.key, target.usage, advertised, [...staffDefinitions.values()]);
    const namedRejection = target.usage === 'additional' && /^rejection:/i.test(target.key);
    card.renderButton.hidden = !renderEmail || !(namedRejection ||
      target.usage === 'builtin' && (definitionFor(card) || PATRON_CONTEXTS.has(target.key)));
    card.renderButton.textContent = namedRejection ? 'Preview rejection email formats' : 'Preview email formats';
    if (card.renderedDraft && (card.renderedDraft.subject !== subject || card.renderedDraft.body !== body ||
      card.renderedDraft.key !== target.key || card.details.hidden || !isContextCurrent(card.renderedDraft.context))) {
      card.renderedDraft.controller.abort();
      card.renderedDraft = null;
      card.delivery.replaceChildren();
      card.example.hidden = false;
    }
    card.previewHeading.textContent = card.example.hidden ? 'Email preview (example data)' : 'Editing example';
    const keys = supported(card);
    card.note.textContent = definitionFor(card)
      ? 'Preview uses synthetic staff and request data. Missing optional values are empty; unsupported placeholders stay visible. No email is sent.'
      : target.usage === 'builtin' && target.key === 'hold_placed'
      ? 'Editing preview only. The hold workflow composes its own plain-text notice with the pickup location when available.'
      : !keys.length
      ? 'Editing preview only. Placeholder support and a sending path are not verified for this configured template. Unresolved placeholders remain literal. No email sent.'
      : target.usage === 'additional'
        ? 'The editing example shows {{title}}, which works for all rejections, including timeouts. A review timeout sends plain text and substitutes only the title. No email sent.'
        : 'Example only, using synthetic data. Unresolved placeholders remain literal; actual values may be blank. No email sent.';
    for (const entry of card.entries) {
      entry.trigger.disabled = !editable(entry) || !keys.length;
      entry.trigger.setAttribute('aria-label', `Insert placeholder into ${target.name} ${entry.role === 'body' ? 'Body' : 'Subject'}`);
    }
  }

  function renderPicker(entry) {
    const keys = supported(entry.card);
    entry.popup.replaceChildren();
    for (const item of placeholderItems(entry.card).filter(item => keys.includes(item.key))) {
      const button = make('button');
      button.type = 'button';
      button.dataset.placeholderKey = item.key;
      button.setAttribute('aria-label', `Insert ${item.name} — {{${item.key}}}`);
      const description = make('small', '', `${item.description} Example: ${item.example}`);
      description.id = `${entry.control.id}-${item.key}-description`;
      button.setAttribute('aria-describedby', description.id);
      button.append(make('span', '', item.name), make('code', '', `{{${item.key}}}`), description);
      entry.popup.append(button);
    }
  }

  async function previewDelivery(card) {
    card.renderedDraft?.controller.abort();
    const target = identity(card.owner);
    const draft = { key: target.key, subject: effectiveText(card, 'subject'), body: effectiveText(card, 'body'),
      context: captureContext(), controller: new view.AbortController() };
    card.renderedDraft = draft;
    card.delivery.textContent = 'Rendering example…';
    const current = () => card.renderedDraft === draft && isActive() && isContextCurrent(draft.context) &&
      card.owner.isConnected && !card.details.hidden;
    try {
      const mail = await renderEmail({ templateKey: target.usage === 'additional' ? 'rejected' : target.key, subject: draft.subject, body: draft.body },
        draft.controller.signal);
      if (!current()) return;
      // Copy only text, breaks and link labels. Example destinations are deliberately inert in Settings.
      const parsed = new view.DOMParser().parseFromString(mail.bodyHtml, 'text/html');
      const html = make('p', 'settings-template-delivered-html');
      for (const child of parsed.body.childNodes) {
        if (child.nodeName === 'BR') html.append(make('br'));
        else if (child.nodeName === 'A') html.append(make('u', '', child.textContent));
        else html.append(document.createTextNode(child.textContent));
      }
      card.example.hidden = true;
      card.previewHeading.textContent = 'Email preview (example data)';
      card.delivery.replaceChildren(make('strong', '', 'Subject'), make('p', '', mail.subject),
        make('strong', '', 'HTML body'), html, make('strong', '', 'Plain-text body'),
        make('p', 'settings-template-delivered-text', mail.bodyText));
    } catch (error) {
      if (current() && !draft.controller.signal.aborted) card.delivery.textContent = error.message || 'Email preview could not be rendered.';
    } finally {
      if (card.renderedDraft === draft && !current()) {
        card.renderedDraft = null;
        card.delivery.replaceChildren();
        card.example.hidden = false;
        card.previewHeading.textContent = 'Editing example';
      }
    }
  }

  function createEntry(card, control) {
    const role = control.dataset.templateField;
    if (!control.id) control.id = `${card.details.id}-${role}`;
    const oldLabel = control.parentElement;
    const field = make('div', 'settings-template-field');
    const heading = make('div', 'settings-template-field-heading');
    const label = make('label', '', role === 'body' ? 'Body' : 'Subject');
    label.htmlFor = control.id;
    const tools = make('span', 'template-placeholder-tools');
    tools.dataset.settingsIgnore = 'true';
    const trigger = make('button', 'secondary-button template-placeholder-trigger', 'Insert placeholder ▾');
    trigger.type = 'button';
    trigger.setAttribute('aria-expanded', 'false');
    const popup = make('div', 'template-placeholder-picker');
    popup.id = `${control.id}-placeholders`;
    popup.setAttribute('popover', 'auto');
    popup.setAttribute('role', 'group');
    popup.setAttribute('aria-label', `Placeholders for ${role === 'body' ? 'Body' : 'Subject'}`);
    trigger.setAttribute('aria-controls', popup.id);
    if (!popup.showPopover) popup.hidden = true;
    tools.append(trigger, popup);
    heading.append(label, tools);
    oldLabel.replaceWith(field);
    field.append(heading, control);
    const entry = { card, control, trigger, popup, role };
    listen(control, 'blur', event => {
      // blur runs before Chromium resets a single-line input's scrollLeft;
      // focusout runs after that reset. Keep this view owned by the same draft.
      const settingsTop = role === 'body' && event.relatedTarget === trigger && root.classList.contains('bounded')
        ? scroller.scrollTop : null;
      entry.scrollBeforeBlur = (control.localName === 'input' || settingsTop !== null) && editable(entry)
        ? { context: captureContext(), value: control.value, start: control.selectionStart, end: control.selectionEnd,
          scrollTop: control.scrollTop, scrollLeft: control.scrollLeft, settingsTop }
        : null;
    });
    listen(control, 'input', () => { entry.scrollBeforeBlur = null; });
    listen(trigger, 'click', () => {
      if (opened?.entry === entry) { clear(); return; }
      clear();
      if (!editable(entry) || !supported(card).length) { refreshCard(card); return; }
      const start = control.selectionStart ?? control.value.length, end = control.selectionEnd ?? control.value.length;
      const prior = entry.scrollBeforeBlur;
      const scroll = document.activeElement !== control && prior && isContextCurrent(prior.context) &&
        prior.value === control.value && prior.start === start && prior.end === end ? prior : control;
      if (scroll.settingsTop != null && root.classList.contains('bounded')) {
        // Focusing the trigger can move the pane away from the editing line.
        scroller.scrollTop = scroll.settingsTop;
        entry.scrollBeforeBlur = null;
      } else {
        control.parentElement.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        trigger.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
      opened = { entry, context: captureContext(), ...identity(card.owner),
        pageX: view.scrollX, pageY: view.scrollY, settingsTop: scroller.scrollTop,
        anchorScrollTop: control.scrollTop, anchorScrollLeft: control.scrollLeft,
        scrollTop: scroll.scrollTop, scrollLeft: scroll.scrollLeft,
        value: control.value,
        start, end };
      renderPicker(entry);
      trigger.setAttribute('aria-expanded', 'true');
      if (popup.showPopover) popup.showPopover(); else popup.hidden = false;
      const bounds = trigger.getBoundingClientRect();
      const width = Math.min(384, Math.max(160, view.innerWidth - 24));
      popup.style.width = `${width}px`;
      popup.style.maxHeight = `${Math.max(120, view.innerHeight - 24)}px`;
      popup.style.left = `${Math.max(12, Math.min(bounds.left, view.innerWidth - width - 12))}px`;
      popup.style.top = `${Math.max(12, Math.min(bounds.bottom + 4, view.innerHeight - popup.getBoundingClientRect().height - 12))}px`;
      popup.querySelector('button')?.focus({ preventScroll: true });
    });
    listen(popup, 'click', event => {
      const button = event.target.closest('[data-placeholder-key]');
      const saved = opened;
      if (!button || !popup.contains(button) || saved?.entry !== entry) return;
      const target = identity(card.owner);
      const key = button.dataset.placeholderKey;
      if (!isContextCurrent(saved.context) || !editable(entry) || control.value !== saved.value ||
          target.key !== saved.key || target.usage !== saved.usage || target.kind !== saved.kind || target.id !== saved.id ||
          !supported(card).includes(key) || !popup.contains(document.activeElement)) { clear(); return; }
      const token = `{{${key}}}`;
      clear();
      restoringEditorFocus = true;
      try {
        insertPlaceholderText(control, token, saved.start, saved.end, saved);
      } finally {
        restoringEditorFocus = false;
      }
      status.textContent = `${token} inserted into ${target.name} ${role === 'body' ? 'Body' : 'Subject'}.`;
    });
    listen(popup, 'toggle', event => { if (event.newState === 'closed' && opened?.entry === entry) clear(); });
    listen(popup, 'focusout', event => {
      if (opened?.entry === entry && event.relatedTarget !== trigger && !popup.contains(event.relatedTarget)) clear();
    });
    return entry;
  }

  function ensureCard(owner) {
    if (cards.has(owner)) return cards.get(owner);
    const draftNumber = owner.matches('.settings-template-row') && !owner.dataset.templateId ? ++nextDraftNumber : null;
    const card = { owner, entries: [], draftNumber };
    owner.classList.add('settings-template-card');
    const legend = owner.querySelector('legend');
    if (legend) legend.classList.add('sr-only');
    const children = [...owner.children].filter(child => child !== legend);
    card.toggle = make('button', 'settings-template-toggle');
    card.toggle.type = 'button';
    card.toggle.dataset.templateToggle = 'true';
    card.toggle.dataset.settingsIgnore = 'true';
    card.toggle.setAttribute('aria-expanded', 'false');
    const chevron = make('span', 'settings-template-chevron', '›');
    chevron.setAttribute('aria-hidden', 'true');
    card.title = make('strong', 'settings-template-title');
    card.titleText = make('span');
    card.ownership = make('span', 'settings-template-source');
    card.title.append(card.titleText, card.ownership);
    card.event = make('p', 'settings-template-event field-help');
    card.subjectExcerpt = make('span', 'settings-template-subject-excerpt');
    card.toggle.append(chevron, card.title, card.subjectExcerpt);
    card.details = make('div', 'settings-template-details');
    card.details.id = `email-template-card-${++nextCardId}`;
    card.details.hidden = true;
    card.title.id = `${card.details.id}-title`;
    card.subjectExcerpt.id = `${card.details.id}-subject-excerpt`;
    card.toggle.setAttribute('aria-labelledby', card.title.id);
    card.toggle.setAttribute('aria-describedby', card.subjectExcerpt.id);
    card.toggle.setAttribute('aria-controls', card.details.id);
    const admin = make('div', 'settings-template-admin');
    const layout = make('div', 'settings-template-layout');
    const editor = make('div', 'settings-template-fields');
    for (const child of children) (child.querySelector('[data-template-field]') ? editor : admin).append(child);
    const preview = make('aside', 'settings-template-preview');
    preview.dataset.settingsIgnore = 'true';
    card.previewHeading = make('h3', '', 'Editing example');
    card.previewHeading.id = `${card.details.id}-preview`;
    preview.setAttribute('aria-labelledby', card.previewHeading.id);
    card.previewSubject = make('p', 'settings-template-preview-subject');
    card.previewBody = make('p', 'settings-template-preview-body');
    card.note = make('p', 'field-help settings-template-preview-note');
    card.renderButton = make('button', 'secondary-button', 'Preview email formats');
    card.renderButton.type = 'button';
    card.delivery = make('div', 'settings-template-delivery');
    card.delivery.setAttribute('aria-live', 'polite');
    listen(card.renderButton, 'click', () => previewDelivery(card));
    card.example = make('div', 'settings-template-example');
    card.example.append(make('strong', '', 'Subject'), card.previewSubject, make('strong', '', 'Body'), card.previewBody);
    preview.append(card.previewHeading, card.example, card.delivery, card.note, card.renderButton);
    card.error = make('p', 'settings-template-error');
    card.error.id = `${card.details.id}-error`;
    card.error.setAttribute('role', 'alert');
    layout.append(editor, preview);
    card.details.append(card.event, admin, layout, card.error);
    owner.append(card.toggle, card.details);
    for (const control of editor.querySelectorAll('[data-template-field]')) card.entries.push(createEntry(card, control));
    if (owner.dataset.templateAudience === 'staff') {
      const help = make('small', 'field-help');
      help.id = `${card.details.id}-placeholder-help`;
      help.append('Use ', make('code', '', '{{recipientName}}'), ' to insert the staff member’s name.');
      editor.prepend(help);
      for (const entry of card.entries) entry.trigger.setAttribute('aria-describedby', help.id);
    }
    cards.set(owner, card);
    listen(card.toggle, 'click', () => setExpanded(card, card.details.hidden));
    return card;
  }

  function clearCardError(card) {
    const control = card.invalidControl;
    if (!control) return;
    if (validationNotice?.control === control) retireValidationNotice();
    control.removeAttribute('aria-invalid');
    const help = (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== card.error.id);
    if (help.length) control.setAttribute('aria-describedby', help.join(' '));
    else control.removeAttribute('aria-describedby');
    card.error.textContent = '';
    card.invalidControl = null;
    card.validationContext = null;
    card.recheck = null;
  }

  function refreshCardError(card) {
    // Edits and inheritance resets both refresh the card. Only revisit the
    // rule that owns the current correction, without revealing or refocusing it.
    if (!card.recheck || !isContextCurrent(card.validationContext)) return;
    const message = card.recheck();
    if (!message) return clearCardError(card);
    if (message === card.error.textContent) return;
    card.error.textContent = message;
    if (validationNotice?.control === card.invalidControl) validationNotice.clear.update?.(message);
  }

  function contentError(owner, control, allowed) {
    if (!control.value.trim()) {
      const label = control.dataset.templateField === 'body' ? 'Body' : 'Subject';
      return `${identity(owner).name}: ${label} is required.`;
    }
    if (!allowed) return;
    for (const [, key] of control.value.matchAll(/{{(\w+)}}/g)) {
      if (!allowed.has(key)) return `${identity(owner).name}: unsupported placeholder {{${key}}}.`;
    }
  }

  function clearValidation() {
    retireValidationNotice();
    for (const owner of panel.querySelectorAll('.settings-template-card')) clearCardError(cards.get(owner));
  }

  function refreshCards(reset = false) {
    clear();
    if (reset) focusSequence++;
    if (reset || validationNotice && (!validationNotice.control.isConnected || !isContextCurrent(validationNotice.context))) {
      retireValidationNotice();
    }
    for (const owner of panel.querySelectorAll('fieldset.settings-template, .settings-template-row')) {
      const card = ensureCard(owner);
      for (const entry of card.entries) {
        const inheritance = owner.querySelector(`[data-template-status="${entry.role}"]`);
        const field = entry.control.closest('.settings-template-field');
        // Keep the focused/clicked reset button mounted when blur refreshes a card.
        if (inheritance && inheritance.parentElement !== field) field.append(inheritance);
      }
      if (reset) {
        clearCardError(card);
        setExpanded(card, false);
        for (const entry of card.entries) entry.scrollBeforeBlur = null;
      }
      refreshCard(card);
    }
    refreshNameQualifiers();
  }

  function showError(control, message, recheck) {
    const owner = control.closest('fieldset.settings-template, .settings-template-row');
    if (!owner) return;
    onReveal();
    const card = ensureCard(owner);
    setExpanded(card, true);
    clearCardError(card);
    card.invalidControl = control;
    card.validationContext = captureContext();
    card.recheck = recheck;
    card.error.textContent = message;
    control.setAttribute('aria-invalid', 'true');
    const described = new Set((control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    described.add(card.error.id);
    control.setAttribute('aria-describedby', [...described].join(' '));
    control.focus();
    onValidationError(control, message);
  }

  listen(panel, 'input', event => {
    const owner = event.target.closest('fieldset.settings-template, .settings-template-row');
    if (!owner) return;
    if (opened) clear();
    const card = ensureCard(owner);
    refreshCard(card);
    if (event.target.matches('.template-display-name, [data-template-field="subject"]')) refreshNameQualifiers();
    if (!restoringEditorFocus && event.target.matches('input[type="text"]')) {
      const sequence = ++focusSequence, context = captureContext();
      // A single-line edit can move the caret horizontally while its row is clipped.
      view.requestAnimationFrame?.(() => revealFocusedControl(event.target, context, sequence));
    }
  });
  listen(panel, 'change', () => refreshCards());
  listen(document, 'focusin', event => {
    const sequence = ++focusSequence;
    if (opened && event.target !== opened.entry.trigger && !opened.entry.popup.contains(event.target)) clear();
    const control = event.target;
    if (restoringEditorFocus || !panel.contains(control) || !control.matches('input, textarea, select') ||
        !control.closest('.settings-template-card')) return;
    const context = captureContext();
    revealFocusedControl(control, context, sequence);
    // Native focus can finish scrolling after focusin. Recheck the same focus
    // owner on the next frame without moving a newer focus or insertion restore.
    view.requestAnimationFrame?.(() => revealFocusedControl(control, context, sequence));
  });
  listen(document, 'keydown', event => {
    if (event.key !== 'Escape' || !opened) return;
    const trigger = opened.entry.trigger;
    event.preventDefault(); event.stopPropagation(); clear(); trigger.focus();
  });
  // invalid does not bubble; capture it before native validation tries to focus a hidden editor.
  listen(panel, 'invalid', event => {
    if (!event.target.closest('fieldset.settings-template, .settings-template-row')) return;
    event.preventDefault();
    const control = event.target;
    showError(control, control.validationMessage, () => control.validationMessage);
  }, true);
  listen(view, 'scroll', event => {
    const saved = opened;
    if (!saved || event.target instanceof view.Node && saved.entry.popup.contains(event.target)) return;
    // Native focus/reveal and single-line blur may queue scroll events before
    // opening. The anchor already uses those positions; later page, editor or
    // ancestor movement still dismisses it and returns focus to the trigger.
    if ((event.target === view || event.target === document) &&
        view.scrollX === saved.pageX && view.scrollY === saved.pageY) return;
    if (event.target === scroller && scroller.scrollTop === saved.settingsTop) return;
    if (event.target === saved.entry.control && saved.entry.control.scrollTop === saved.anchorScrollTop &&
        saved.entry.control.scrollLeft === saved.anchorScrollLeft) return;
    if (event.target === saved.entry.control) saved.entry.scrollBeforeBlur = null;
    const pickerHadFocus = saved.entry.popup.contains(document.activeElement);
    clear();
    if (pickerHadFocus && editable(saved.entry)) saved.entry.trigger.focus({ preventScroll: true });
  }, true);
  listen(view, 'resize', clear);
  listen(view, 'blur', clear);

  return { clear, refresh: refreshCards, showError, retireValidationNotice, clearValidation,
    ownValidationNotice(control, message, clearNotice) {
      const card = cards.get(control.closest('fieldset.settings-template, .settings-template-row'));
      if (!card || card.invalidControl !== control || card.error.textContent !== message ||
          !control.isConnected || !isContextCurrent(card.validationContext)) {
        clearNotice();
        return;
      }
      retireValidationNotice();
      validationNotice = { control, context: card.validationContext, clear: clearNotice };
    },
    populate(keys, definitions = []) {
      advertised = Array.isArray(keys) ? [...keys] : [];
      staffDefinitions = new Map((Array.isArray(definitions) ? definitions : [])
        .filter(item => item?.templateKey && Array.isArray(item.placeholders))
        .map(item => [item.templateKey, item]));
      refreshCards(true);
    },
    validate(operations, system, editor) {
      for (const operation of operations) {
        const staffTemplate = staffDefinitions.has(operation.templateKey);
        if (operation.reset || !system && !operation.isCustom && !staffTemplate) continue;
        const owner = editor || [...panel.querySelectorAll('fieldset.settings-template, .settings-template-row')]
          .find(candidate => identity(candidate).key === operation.templateKey &&
            (Boolean(operation.isCustom) === (candidate.dataset.templateKind === 'custom')));
        if (!owner) continue;
        const allowed = staffTemplate
          ? new Set(supportedPlaceholderKeys(operation.templateKey, 'builtin', [...staffDefinitions.values()])) : null;
        for (const role of ['subject', 'body']) {
          const control = owner.querySelector(`[data-template-field="${role}"]`);
          const recheck = () => contentError(owner, control, allowed);
          const message = recheck();
          if (message) {
            showError(control, message, recheck);
            throw new Error(message);
          }
        }
      }
    }
  };
}
