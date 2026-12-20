import { insertPlaceholderText } from './placeholder-editing.js';

// StaffEmailTemplateCatalog uses .NET 10's BMP word characters (L, Mn, Nd, Pc).
// Keep the ranges fixed to that runtime: JavaScript's Unicode data can differ,
// and Unicode-mode matching can also include supplementary characters.
const staffPlaceholderPattern = new RegExp('{{([' +
  '0-9A-Z_a-z\u00aa\u00b5\u00ba\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02c1\u02c6-\u02d1\u02e0-\u02e4\u02ec' +
  '\u02ee\u0300-\u0374\u0376\u0377\u037a-\u037d\u037f\u0386\u0388-\u038a\u038c\u038e-\u03a1' +
  '\u03a3-\u03f5\u03f7-\u0481\u0483-\u0487\u048a-\u052f\u0531-\u0556\u0559\u0560-\u0588\u0591-\u05bd' +
  '\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u05d0-\u05ea\u05ef-\u05f2\u0610-\u061a\u0620-\u0669' +
  '\u066e-\u06d3\u06d5-\u06dc\u06df-\u06e8\u06ea-\u06fc\u06ff\u0710-\u074a\u074d-\u07b1\u07c0-\u07f5' +
  '\u07fa\u07fd\u0800-\u082d\u0840-\u085b\u0860-\u086a\u0870-\u0887\u0889-\u088e\u0897-\u08e1' +
  '\u08e3-\u0902\u0904-\u093a\u093c\u093d\u0941-\u0948\u094d\u0950-\u0963\u0966-\u096f\u0971-\u0981' +
  '\u0985-\u098c\u098f\u0990\u0993-\u09a8\u09aa-\u09b0\u09b2\u09b6-\u09b9\u09bc\u09bd\u09c1-\u09c4' +
  '\u09cd\u09ce\u09dc\u09dd\u09df-\u09e3\u09e6-\u09f1\u09fc\u09fe\u0a01\u0a02\u0a05-\u0a0a\u0a0f\u0a10' +
  '\u0a13-\u0a28\u0a2a-\u0a30\u0a32\u0a33\u0a35\u0a36\u0a38\u0a39\u0a3c\u0a41\u0a42\u0a47\u0a48' +
  '\u0a4b-\u0a4d\u0a51\u0a59-\u0a5c\u0a5e\u0a66-\u0a75\u0a81\u0a82\u0a85-\u0a8d\u0a8f-\u0a91' +
  '\u0a93-\u0aa8\u0aaa-\u0ab0\u0ab2\u0ab3\u0ab5-\u0ab9\u0abc\u0abd\u0ac1-\u0ac5\u0ac7\u0ac8\u0acd' +
  '\u0ad0\u0ae0-\u0ae3\u0ae6-\u0aef\u0af9-\u0aff\u0b01\u0b05-\u0b0c\u0b0f\u0b10\u0b13-\u0b28' +
  '\u0b2a-\u0b30\u0b32\u0b33\u0b35-\u0b39\u0b3c\u0b3d\u0b3f\u0b41-\u0b44\u0b4d\u0b55\u0b56\u0b5c\u0b5d' +
  '\u0b5f-\u0b63\u0b66-\u0b6f\u0b71\u0b82\u0b83\u0b85-\u0b8a\u0b8e-\u0b90\u0b92-\u0b95\u0b99\u0b9a' +
  '\u0b9c\u0b9e\u0b9f\u0ba3\u0ba4\u0ba8-\u0baa\u0bae-\u0bb9\u0bc0\u0bcd\u0bd0\u0be6-\u0bef\u0c00' +
  '\u0c04-\u0c0c\u0c0e-\u0c10\u0c12-\u0c28\u0c2a-\u0c39\u0c3c-\u0c40\u0c46-\u0c48\u0c4a-\u0c4d' +
  '\u0c55\u0c56\u0c58-\u0c5a\u0c5d\u0c60-\u0c63\u0c66-\u0c6f\u0c80\u0c81\u0c85-\u0c8c\u0c8e-\u0c90' +
  '\u0c92-\u0ca8\u0caa-\u0cb3\u0cb5-\u0cb9\u0cbc\u0cbd\u0cbf\u0cc6\u0ccc\u0ccd\u0cdd\u0cde' +
  '\u0ce0-\u0ce3\u0ce6-\u0cef\u0cf1\u0cf2\u0d00\u0d01\u0d04-\u0d0c\u0d0e-\u0d10\u0d12-\u0d3d' +
  '\u0d41-\u0d44\u0d4d\u0d4e\u0d54-\u0d56\u0d5f-\u0d63\u0d66-\u0d6f\u0d7a-\u0d7f\u0d81\u0d85-\u0d96' +
  '\u0d9a-\u0db1\u0db3-\u0dbb\u0dbd\u0dc0-\u0dc6\u0dca\u0dd2-\u0dd4\u0dd6\u0de6-\u0def\u0e01-\u0e3a' +
  '\u0e40-\u0e4e\u0e50-\u0e59\u0e81\u0e82\u0e84\u0e86-\u0e8a\u0e8c-\u0ea3\u0ea5\u0ea7-\u0ebd' +
  '\u0ec0-\u0ec4\u0ec6\u0ec8-\u0ece\u0ed0-\u0ed9\u0edc-\u0edf\u0f00\u0f18\u0f19\u0f20-\u0f29\u0f35' +
  '\u0f37\u0f39\u0f40-\u0f47\u0f49-\u0f6c\u0f71-\u0f7e\u0f80-\u0f84\u0f86-\u0f97\u0f99-\u0fbc\u0fc6' +
  '\u1000-\u102a\u102d-\u1030\u1032-\u1037\u1039\u103a\u103d-\u1049\u1050-\u1055\u1058-\u1061' +
  '\u1065\u1066\u106e-\u1082\u1085\u1086\u108d\u108e\u1090-\u1099\u109d\u10a0-\u10c5\u10c7\u10cd' +
  '\u10d0-\u10fa\u10fc-\u1248\u124a-\u124d\u1250-\u1256\u1258\u125a-\u125d\u1260-\u1288\u128a-\u128d' +
  '\u1290-\u12b0\u12b2-\u12b5\u12b8-\u12be\u12c0\u12c2-\u12c5\u12c8-\u12d6\u12d8-\u1310\u1312-\u1315' +
  '\u1318-\u135a\u135d-\u135f\u1380-\u138f\u13a0-\u13f5\u13f8-\u13fd\u1401-\u166c\u166f-\u167f' +
  '\u1681-\u169a\u16a0-\u16ea\u16f1-\u16f8\u1700-\u1714\u171f-\u1733\u1740-\u1753\u1760-\u176c' +
  '\u176e-\u1770\u1772\u1773\u1780-\u17b5\u17b7-\u17bd\u17c6\u17c9-\u17d3\u17d7\u17dc\u17dd' +
  '\u17e0-\u17e9\u180b-\u180d\u180f-\u1819\u1820-\u1878\u1880-\u18aa\u18b0-\u18f5\u1900-\u191e' +
  '\u1920-\u1922\u1927\u1928\u1932\u1939-\u193b\u1946-\u196d\u1970-\u1974\u1980-\u19ab\u19b0-\u19c9' +
  '\u19d0-\u19d9\u1a00-\u1a18\u1a1b\u1a20-\u1a54\u1a56\u1a58-\u1a5e\u1a60\u1a62\u1a65-\u1a6c' +
  '\u1a73-\u1a7c\u1a7f-\u1a89\u1a90-\u1a99\u1aa7\u1ab0-\u1abd\u1abf-\u1ace\u1b00-\u1b03\u1b05-\u1b34' +
  '\u1b36-\u1b3a\u1b3c\u1b42\u1b45-\u1b4c\u1b50-\u1b59\u1b6b-\u1b73\u1b80\u1b81\u1b83-\u1ba0' +
  '\u1ba2-\u1ba5\u1ba8\u1ba9\u1bab-\u1be6\u1be8\u1be9\u1bed\u1bef-\u1bf1\u1c00-\u1c23\u1c2c-\u1c33' +
  '\u1c36\u1c37\u1c40-\u1c49\u1c4d-\u1c7d\u1c80-\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1cd0-\u1cd2' +
  '\u1cd4-\u1ce0\u1ce2-\u1cf6\u1cf8-\u1cfa\u1d00-\u1f15\u1f18-\u1f1d\u1f20-\u1f45\u1f48-\u1f4d' +
  '\u1f50-\u1f57\u1f59\u1f5b\u1f5d\u1f5f-\u1f7d\u1f80-\u1fb4\u1fb6-\u1fbc\u1fbe\u1fc2-\u1fc4' +
  '\u1fc6-\u1fcc\u1fd0-\u1fd3\u1fd6-\u1fdb\u1fe0-\u1fec\u1ff2-\u1ff4\u1ff6-\u1ffc\u203f\u2040\u2054' +
  '\u2071\u207f\u2090-\u209c\u20d0-\u20dc\u20e1\u20e5-\u20f0\u2102\u2107\u210a-\u2113\u2115' +
  '\u2119-\u211d\u2124\u2126\u2128\u212a-\u212d\u212f-\u2139\u213c-\u213f\u2145-\u2149\u214e' +
  '\u2183\u2184\u2c00-\u2ce4\u2ceb-\u2cf3\u2d00-\u2d25\u2d27\u2d2d\u2d30-\u2d67\u2d6f\u2d7f-\u2d96' +
  '\u2da0-\u2da6\u2da8-\u2dae\u2db0-\u2db6\u2db8-\u2dbe\u2dc0-\u2dc6\u2dc8-\u2dce\u2dd0-\u2dd6' +
  '\u2dd8-\u2dde\u2de0-\u2dff\u2e2f\u3005\u3006\u302a-\u302d\u3031-\u3035\u303b\u303c\u3041-\u3096' +
  '\u3099\u309a\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u3105-\u312f\u3131-\u318e\u31a0-\u31bf' +
  '\u31f0-\u31ff\u3400-\u4dbf\u4e00-\ua48c\ua4d0-\ua4fd\ua500-\ua60c\ua610-\ua62b\ua640-\ua66f' +
  '\ua674-\ua67d\ua67f-\ua6e5\ua6f0\ua6f1\ua717-\ua71f\ua722-\ua788\ua78b-\ua7cd\ua7d0\ua7d1\ua7d3' +
  '\ua7d5-\ua7dc\ua7f2-\ua822\ua825\ua826\ua82c\ua840-\ua873\ua882-\ua8b3\ua8c4\ua8c5\ua8d0-\ua8d9' +
  '\ua8e0-\ua8f7\ua8fb\ua8fd-\ua92d\ua930-\ua951\ua960-\ua97c\ua980-\ua982\ua984-\ua9b3\ua9b6-\ua9b9' +
  '\ua9bc\ua9bd\ua9cf-\ua9d9\ua9e0-\ua9fe\uaa00-\uaa2e\uaa31\uaa32\uaa35\uaa36\uaa40-\uaa4c' +
  '\uaa50-\uaa59\uaa60-\uaa76\uaa7a\uaa7c\uaa7e-\uaac2\uaadb-\uaadd\uaae0-\uaaea\uaaec\uaaed' +
  '\uaaf2-\uaaf4\uaaf6\uab01-\uab06\uab09-\uab0e\uab11-\uab16\uab20-\uab26\uab28-\uab2e\uab30-\uab5a' +
  '\uab5c-\uab69\uab70-\uabe2\uabe5\uabe8\uabed\uabf0-\uabf9\uac00-\ud7a3\ud7b0-\ud7c6\ud7cb-\ud7fb' +
  '\uf900-\ufa6d\ufa70-\ufad9\ufb00-\ufb06\ufb13-\ufb17\ufb1d-\ufb28\ufb2a-\ufb36\ufb38-\ufb3c\ufb3e' +
  '\ufb40\ufb41\ufb43\ufb44\ufb46-\ufbb1\ufbd3-\ufd3d\ufd50-\ufd8f\ufd92-\ufdc7\ufdf0-\ufdfb' +
  '\ufe00-\ufe0f\ufe20-\ufe2f\ufe33\ufe34\ufe4d-\ufe4f\ufe70-\ufe74\ufe76-\ufefc\uff10-\uff19' +
  '\uff21-\uff3a\uff3f\uff41-\uff5a\uff66-\uffbe\uffc2-\uffc7\uffca-\uffcf\uffd2-\uffd7\uffda-\uffdc' +
  ']+)}}', 'g');


// The renderer supplies each template's keys. Keep the picker order and help text here.
export const PLACEHOLDERS = [
  { key: 'name', name: 'Patron name', description: 'Patron’s full name; Library Patron when unavailable.', example: 'Alex Reader' },
  { key: 'title', name: 'Requested title', description: 'Requested title.', example: 'Example title' },
  { key: 'author', name: 'Author or creator', description: 'Request author or creator; may be blank.', example: 'Example creator' },
  { key: 'format', name: 'Material format', description: 'Requested material-format label.', example: 'Video Game' },
  { key: 'barcode', name: 'Library card barcode', description: 'Full library card number. Use only when needed.', example: '00000000000000' },
  { key: 'firstName', name: 'Patron first name', description: 'Patron’s first name, when available.', example: 'Alex' },
  { key: 'lastName', name: 'Patron last name', description: 'Patron’s last name, when available.', example: 'Reader' },
  { key: 'libraryName', name: 'Handling library', description: 'Library handling the suggestion.', example: 'Library Two' },
  { key: 'requestId', name: 'Request ID', description: 'Original suggestion number.', example: '9007199254740993' },
  { key: 'submissionDate', name: 'Submission date', description: 'Original local submission date.', example: 'November 5, 2026' },
  { key: 'patronPortalUrl', name: 'Suggestion portal', description: 'Public suggestion portal for the handling library, when available.', example: 'https://example.org/patron/?libraryOrgId=2' },
  { key: 'maskedBarcode', name: 'Masked library card', description: 'Recommended for privacy. Shows only the last four characters when available.', example: '••••0000' },
  { key: 'pickupLocation', name: 'Hold pickup location', description: 'Actual pickup branch recorded for the confirmed hold, when known.', example: 'North Branch' },
  { key: 'autoHold', name: 'Automatic hold requested', description: 'Yes or No. A request does not guarantee a hold.', example: 'Yes' },
  { key: 'preferredPickupLocation', name: 'Preferred pickup location', description: 'Pickup branch on the suggestion when an automatic hold is requested.', example: 'South Branch' },
  { key: 'identifier', name: 'ISBN/UPC', description: 'ISBN or UPC recorded on the suggestion.', example: '012345678X' },
  { key: 'publication', name: 'Publication', description: 'Publication selection or exact publication date, when known.', example: 'Coming soon' }
];
const EVENTS = {
  suggestion_submitted: 'Sent when a suggestion is received',
  purchase_approved: 'Sent when a purchase is approved',
  already_owned_pending: 'Sent when the library owns the item or has it on order and will try to place a hold.',
  already_owned_closed: 'Sent when the library owns the item or has it on order and closes the suggestion without a hold.',
  hold_placed: 'Sent when a hold is confirmed. The patron still needs to wait for a pickup notice.',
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

export function templateLabelSuffixes(templates, actionLabel) {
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
  const collisions = () => {
    const labels = names.map((name, index) => name + suffixes[index]);
    // The reset action includes a qualified template name and can itself match a literal name.
    if (actionLabel) labels.push(actionLabel(labels));
    return duplicateLabelGroups(labels);
  };
  for (const group of collisions()) {
    for (const index of group) {
      if (identities[index]) suffixes[index] = identities[index];
    }
  }
  // Literal names can also match ID labels. Unique trailing identities distinguish the full collection.
  return collisions().length ? identities : suffixes;
}

export function supportedPlaceholderKeys(templateKey, usage, advertised, staffDefinitions = []) {
  const staffTemplate = staffDefinitions.find(item => item?.templateKey === templateKey);
  if (usage === 'builtin' && staffTemplate) return (staffTemplate.placeholders || []).map(item => item.key);
  const key = usage === 'builtin' ? templateKey
    : usage === 'additional' && /^rejection:/i.test(templateKey || '') ? 'rejected' : null;
  return key && Array.isArray(advertised?.[key]) ? advertised[key] : [];
}

export function createEmailTemplatePlaceholders({ root, panel, listen, captureContext, isContextCurrent, isActive, renderEmail,
  templateValue = (owner, role, value) => value,
  onReveal = () => {}, onValidationError = () => {} }) {
  const document = root.ownerDocument;
  const view = document.defaultView;
  const scroller = root.querySelector('#settings-scroll');
  const cards = new WeakMap();
  let advertised = {};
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
    return supportedPlaceholderKeys(target.key, target.usage, advertised, [...staffDefinitions.values()]);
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
    return templateValue(card.owner, role, control.value);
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
    const keys = supported(card);
    const rejection = target.usage === 'additional' || target.key === 'rejected';
    card.options.hidden = !keys.length;
    card.note.textContent = !keys.length
      ? 'Preview unavailable. Placeholder support and a sending path are not verified for this configured template.'
      : rejection
        ? 'These placeholders work for manual and automatic rejections, including timeouts. No email is sent.'
        : 'Fictional example. Missing optional values are empty or omitted. No email is sent.';
    if (!keys.length || card.details.hidden || !isActive() || !renderEmail) {
      cancelPreview(card);
    } else {
      schedulePreview(card, { templateKey: rejection ? 'rejected' : target.key, subject, body,
        completeExample: card.scenario.value === 'complete',
        ...(card.assignment ? { autoAssigned: card.assignment.value === 'assigned' } : {}) }, keys);
    }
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
      const description = make('small', '', item.example ? `${item.description} Example: ${item.example}` : item.description);
      description.id = `${entry.control.id}-${item.key}-description`;
      button.setAttribute('aria-describedby', description.id);
      button.append(make('span', '', item.name), make('code', '', `{{${item.key}}}`), description);
      entry.popup.append(button);
    }
  }

  function cancelPreview(card) {
    if (!card?.preview) return;
    view.clearTimeout(card.preview.timer);
    card.preview.controller.abort();
    card.preview = null;
    card.delivery.replaceChildren();
    card.previewStatus.textContent = '';
    card.diagnostics.replaceChildren();
  }

  function schedulePreview(card, input, keys) {
    const prior = card.preview;
    if (prior && isContextCurrent(prior.context) &&
        Object.keys(input).every(key => prior.input[key] === input[key])) return;
    cancelPreview(card);
    const preview = { input, context: captureContext(), controller: new view.AbortController() };
    card.preview = preview;
    for (const [label, value] of [['Subject', input.subject], ['Body', input.body]]) {
      const invalid = new Set();
      for (const [token, name] of value.matchAll(/{{([^{}]*?)}}|{{[^{}]*|}}/g)) {
        if (!keys.includes(name)) invalid.add(token);
      }
      if (invalid.size) {
        card.diagnostics.append(make('p', '', label + ': Unsupported or unresolved placeholder ' + [...invalid].join(', ')));
      }
    }
    card.previewStatus.textContent = 'Updating preview…';
    preview.timer = view.setTimeout(() => previewDelivery(card, preview), 250);
  }

  function previewHtml(markup) {
    // Reject other tags before parsing, so even an invalid response cannot load images or frames.
    if (markup.replace(/<br>|<\/?strong>|<a href="[^"<>]*">|<\/a>/g, '').includes('<')) {
      throw new Error('Unexpected preview markup.');
    }
    // Start inside body. The HTML document parser otherwise discards leading whitespace.
    const parsed = new view.DOMParser().parseFromString('<body>' + markup, 'text/html');
    const html = make('p', 'settings-template-delivered-html');
    for (const child of parsed.body.childNodes) {
      if (child.nodeName === 'BR') html.append(make('br'));
      else if (child.nodeName === 'STRONG') html.append(make('strong', '', child.textContent));
      else if (child.nodeName === 'A') html.append(make('u', '', child.textContent));
      else html.append(document.createTextNode(child.textContent));
    }
    return html;
  }

  function showFormat(card) {
    const text = card.format.value === 'text';
    for (const node of card.delivery.querySelectorAll('.settings-template-delivered-html')) node.hidden = text;
    for (const node of card.delivery.querySelectorAll('.settings-template-delivered-text')) node.hidden = !text;
  }

  async function previewDelivery(card, preview) {
    const current = () => card.preview === preview && isActive() && isContextCurrent(preview.context) &&
      card.owner.isConnected && !card.details.hidden;
    if (!current()) return;
    try {
      const mail = await renderEmail(preview.input, preview.controller.signal);
      if (!current()) return;
      if (![mail?.subject, mail?.bodyHtml, mail?.bodyText].every(value => typeof value === 'string')) {
        throw new Error('Incomplete preview.');
      }
      card.delivery.replaceChildren(make('strong', '', 'Subject'), make('p', 'settings-template-preview-subject', mail.subject),
        make('strong', '', 'Body'), previewHtml(mail.bodyHtml), make('p', 'settings-template-delivered-text', mail.bodyText));
      showFormat(card);
      const blank = [];
      if (!/\P{White_Space}/u.test(mail.subject)) blank.push('subject');
      if (!/\P{White_Space}/u.test(mail.bodyText)) blank.push('body');
      card.previewStatus.textContent = blank.length
        ? 'This example has a blank ' + blank.join(' and ') + '. A message needs both a subject and a body.'
        : 'Preview updated.';
    } catch {
      if (current()) card.previewStatus.textContent = 'Preview unavailable. Edit the draft or reopen the template to try again.';
    }
  }

  function previewOption(card, name, label, choices) {
    const field = make('label', '', label);
    const select = make('select', 'settings-template-' + name);
    for (const [value, text] of choices) {
      const option = make('option', '', text);
      option.value = value;
      select.append(option);
    }
    field.append(select);
    card.options.append(field);
    return select;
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
    const heading = make('h3', '', 'Email preview');
    heading.id = `${card.details.id}-preview`;
    preview.setAttribute('aria-labelledby', heading.id);
    card.options = make('div', 'settings-template-options');
    card.scenario = previewOption(card, 'scenario', 'Scenario',
      [['complete', 'Complete example'], ['missing', 'Missing optional information']]);
    if (owner.dataset.templateKey === 'staff_new_patron_request') {
      card.assignment = previewOption(card, 'assignment', 'Assignment at submission',
        [['assigned', 'Auto-assigned'], ['unclaimed', 'Unclaimed']]);
    }
    card.format = previewOption(card, 'format', 'Preview format', [['html', 'HTML'], ['text', 'Plain text']]);
    listen(card.format, 'change', () => showFormat(card));
    card.previewStatus = make('p', 'field-help settings-template-preview-status');
    card.previewStatus.setAttribute('role', 'status');
    card.diagnostics = make('div', 'settings-template-preview-diagnostics');
    card.diagnostics.setAttribute('aria-live', 'polite');
    card.note = make('p', 'field-help settings-template-preview-note');
    card.delivery = make('div', 'settings-template-delivery');
    preview.append(heading, card.options, card.previewStatus, card.diagnostics, card.delivery, card.note);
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
    const role = control.dataset.templateField;
    const value = allowed ? templateValue(owner, role, control.value) : control.value;
    // .NET IsNullOrWhiteSpace counts U+0085 as whitespace and U+FEFF as content.
    const blank = allowed ? /^\p{White_Space}*$/u.test(value) : !value.trim();
    if (blank) {
      const label = role === 'body' ? 'Body' : 'Subject';
      return `${identity(owner).name}: ${label} is required.`;
    }
    if (!allowed) return;
    for (const [, key] of value.matchAll(staffPlaceholderPattern)) {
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
        card.scenario.value = 'complete';
        if (card.assignment) card.assignment.value = 'assigned';
        card.format.value = 'html';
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

  return { refresh: refreshCards, showError, retireValidationNotice, clearValidation,
    clear() {
      clear();
      for (const owner of panel.querySelectorAll('.settings-template-card')) cancelPreview(cards.get(owner));
    },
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
      advertised = keys || {};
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
          ? new Set(supportedPlaceholderKeys(operation.templateKey, 'builtin', advertised, [...staffDefinitions.values()])) : null;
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
