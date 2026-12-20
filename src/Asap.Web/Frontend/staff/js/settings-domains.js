import { byDisplayLabel } from './display-order.js';
import { focusInheritancePreview, inheritanceStatus, openSettingEditor } from './settings-inheritance.js';
import { clean, clone, hasTemplateText } from './settings-values.js';

let nextRulePanelId = 0;
let nextTemplateRowId = 0;

function pickerScrollBounds(scroller) {
  const rect = scroller.getBoundingClientRect();
  // Client dimensions are unscaled while the rendered rectangle includes CSS zoom.
  const zoom = scroller.currentCSSZoom ?? 1;
  const left = rect.left + scroller.clientLeft * zoom;
  const top = rect.top + scroller.clientTop * zoom;
  return { left, right: left + scroller.clientWidth * zoom, top, bottom: top + scroller.clientHeight * zoom };
}

function pickerViewportBounds(scroller) {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  const right = left + (viewport?.width ?? window.innerWidth);
  const bottom = top + (viewport?.height ?? window.innerHeight);
  if (!scroller) return { left, right, top, bottom };
  const pane = pickerScrollBounds(scroller);
  return { left: Math.max(left, pane.left), right: Math.min(right, pane.right),
    top: Math.max(top, pane.top), bottom: Math.min(bottom, pane.bottom) };
}

export function isPickerOptionVisible(list, active, scroller) {
  if (!active || list.hidden) return false;
  const visible = pickerViewportBounds(scroller);
  const scroll = pickerScrollBounds(list);
  const option = active.getBoundingClientRect();
  const midpoint = (option.top + option.bottom) / 2;
  return midpoint > Math.max(visible.top, scroll.top) && midpoint < Math.min(visible.bottom, scroll.bottom) &&
    Math.min(visible.right, scroll.right, option.right) > Math.max(visible.left, scroll.left, option.left);
}

export function scrollPickerOption(list, active) {
  if (!active || list.hidden) return;
  // Keyboard navigation scrolls only the listbox.
  const { top, bottom } = pickerScrollBounds(list);
  const option = active.getBoundingClientRect();
  const zoom = list.currentCSSZoom ?? 1;
  if (option.bottom - option.top > bottom - top) {
    const midpoint = (option.top + option.bottom) / 2;
    if (midpoint <= top || midpoint >= bottom) {
      list.scrollTop += (midpoint - (top + bottom) / 2) / zoom;
    }
  } else if (option.top < top) list.scrollTop += (option.top - top) / zoom;
  else if (option.bottom > bottom) list.scrollTop += (option.bottom - bottom) / zoom;
}

export function positionSettingsPicker(search, list, scroller, reveal) {
  if (reveal) search.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const visible = pickerViewportBounds(scroller);
  const zoom = search.currentCSSZoom ?? 1;
  const gap = 6 * zoom;
  const top = visible.top + gap;
  const bottom = visible.bottom - gap;
  const input = search.getBoundingClientRect();
  // Scrolling away dismisses the list without pulling the page back to the input.
  if (!reveal && (input.top < top - 1 || input.bottom > bottom + 1 ||
      input.right <= visible.left || input.left >= visible.right)) return false;
  if (!list.hidden) {
    const above = Math.max(0, input.top - top - gap);
    const below = Math.max(0, bottom - input.bottom - gap);
    list.classList.toggle('opens-up', above > below);
    list.style.setProperty('--settings-picker-space', `${Math.max(above, below) / zoom}px`);
  }
  return true;
}

function element(tag, attributes = {}, children = []) {
  const value = document.createElement(tag);
  for (const [name, attribute] of Object.entries(attributes)) {
    if (attribute === null || attribute === undefined) continue;
    if (name === 'className') value.className = attribute;
    else if (name === 'text') value.textContent = attribute;
    else if (name === 'checked') value.checked = Boolean(attribute);
    else if (name === 'disabled') value.disabled = Boolean(attribute);
    else if (name === 'readOnly') value.readOnly = Boolean(attribute);
    else if (name === 'value') value.value = attribute;
    else value.setAttribute(name, String(attribute));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child !== null && child !== undefined) value.append(
      child instanceof globalThis.Node ? child : document.createTextNode(String(child))
    );
  }
  return value;
}

function property(value, key) {
  if (!value || typeof value !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  const pascal = key.charAt(0).toUpperCase() + key.slice(1);
  return value[pascal];
}

function stringId(value) {
  const result = clean(value);
  return result;
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function bool(value, fallback = false) {
  return value === undefined || value === null ? fallback : Boolean(value);
}

function numeric(value, fallback = 0) {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function checkbox(label, checked, className = 'settings-inline-check') {
  const input = element('input', { type: 'checkbox', checked });
  return { input, wrapper: element('label', { className }, [input, element('span', { text: label })]) };
}

function select(options, value, attributes = {}) {
  const control = element('select', attributes);
  for (const option of options) {
    control.append(element('option', {
      value: option.value,
      text: option.label,
      selected: String(option.value) === String(value ?? '')
    }));
  }
  control.value = value === null || value === undefined ? '' : String(value);
  return control;
}

function field(label, control, className = 'settings-domain-field') {
  return element('label', { className }, [element('span', { text: label }), control]);
}

function normalizeOption(value, index) {
  if (typeof value === 'string') {
    const label = clean(value) || `Option ${index + 1}`;
    return { id: label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `option_${index + 1}`, label, enabled: true, sortOrder: (index + 1) * 10 };
  }
  const label = property(value, 'label') ?? property(value, 'value') ?? property(value, 'name');
  return {
    id: stringId(property(value, 'id') ?? property(value, 'key')) || `option_${index + 1}`,
    label: label || `Option ${index + 1}`,
    enabled: bool(property(value, 'enabled'), true),
    sortOrder: numeric(property(value, 'sortOrder'), (index + 1) * 10)
  };
}

function formatField(value, name, override) {
  const nested = property(value, name);
  const mode = property(override, `${name}Mode`) ?? property(nested, 'mode') ?? property(value, `${name}Mode`);
  const label = property(override, `${name}Label`) ?? property(nested, 'label') ?? property(value, `${name}Label`);
  return {
    mode: clean(mode) || (name === 'title' ? 'required' : 'optional'),
    label: typeof label === 'string' && label.trim() ? label : (name === 'title' ? 'Title' : name === 'identifier' ? 'Identifier number' : name === 'publication' ? 'Publication Timing' : 'Author')
  };
}

function normalizeFormats(values) {
  return array(values).map((value, index) => {
    const fields = {};
    for (const name of ['title', 'author', 'identifier', 'publication']) {
      fields[name] = formatField(value, name);
    }
    return {
      id: stringId(property(value, 'id') ?? property(value, 'materialFormatId')),
      version: stringId(property(value, 'version')),
      code: clean(property(value, 'code')) || `format_${index + 1}`,
      ownerOrganizationId: numeric(property(value, 'ownerOrganizationId'), 1),
      label: property(value, 'label') ?? 'Unresolved material format',
      sortOrder: numeric(property(value, 'sortOrder'), (index + 1) * 10),
      isEnabled: bool(property(value, 'isEnabled') ?? property(value, 'enabled'), true),
      messageBehavior: clean(property(value, 'messageBehavior')) || 'none',
      message: property(value, 'message') ?? null,
      fields,
      overridden: bool(property(value, 'overridden'))
    };
  });
}

function customRuleLabel(rule) {
  return property(rule, 'labelOverride') ?? property(rule, 'label') ?? null;
}

function normalizeRule(value, fallback = {}) {
  const result = {
    code: clean(property(value, 'code') ?? property(value, 'format')) || clean(property(fallback, 'code')) || '',
    messageBehavior: clean(property(value, 'messageBehavior')) || clean(property(fallback, 'messageBehavior')) || 'none',
    message: property(value, 'message') ?? property(fallback, 'message') ?? null,
    customFields: {}
  };
  for (const name of ['title', 'author', 'identifier', 'publication']) {
    const source = property(value, name) || property(fallback, name) || {};
    result[name] = {
      mode: clean(property(source, 'mode')) || (name === 'title' ? 'required' : 'optional'),
      label: clean(property(source, 'label')) || (name === 'title' ? 'Title' : name === 'identifier' ? 'Identifier number' : name === 'publication' ? 'Publication Timing' : 'Author')
    };
  }
  const custom = property(value, 'customFields') || property(fallback, 'customFields');
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    result.customFields = Object.fromEntries(Object.entries(custom).map(([key, item]) => [key, {
      mode: clean(property(item, 'mode')) || 'hidden',
      labelOverride: customRuleLabel(item)
    }]));
  }
  return result;
}

function normalizeCustomFields(values) {
  return array(values).map((value, index) => ({
    id: stringId(property(value, 'id')),
    key: clean(property(value, 'key') ?? property(value, 'fieldKey')) || `field_${index + 1}`,
    type: clean(property(value, 'type') ?? property(value, 'fieldType')) || 'text',
    label: property(value, 'label') || `Field ${index + 1}`,
    helpText: property(value, 'helpText') ?? null,
    enabled: bool(property(value, 'enabled'), true),
    sortOrder: numeric(property(value, 'sortOrder'), (index + 1) * 10),
    options: array(property(value, 'options')).map(normalizeOption)
  }));
}

const BUILTIN_TEMPLATE_KEYS = new Set([
  'suggestion_submitted',
  'purchase_approved',
  'already_owned_pending',
  'already_owned_closed',
  'hold_placed',
  'rejected',
  'staff_title_assignment',
  'staff_new_patron_request',
  'staff_automatic_assignment',
  'staff_purchase_reminder',
  'staff_additional_copy_reminder',
  'staff_additional_copy_assignment',
  'staff_weekly_summary'
]);

function normalizeTemplate(value, index) {
  return {
    id: stringId(property(value, 'id')),
    version: stringId(property(value, 'version')),
    organizationId: stringId(property(value, 'organizationId')),
    sourceTemplateId: stringId(property(value, 'sourceTemplateId')),
    templateKey: clean(property(value, 'templateKey') ?? property(value, 'key')) || `rejection:template_${index + 1}`,
    displayName: clean(property(value, 'displayName')),
    subject: property(value, 'subject') ?? property(value, 'subjectTemplate') ?? null,
    body: property(value, 'body') ?? property(value, 'bodyTemplate') ?? null,
    sortOrder: numeric(property(value, 'sortOrder'), 0),
    enabled: property(value, 'enabled') !== false && property(value, 'isHidden') !== true,
    isCustom: Boolean(property(value, 'isCustom') ?? property(value, 'custom')),
    overridden: Boolean(property(value, 'overridden')),
    subjectBaseline: property(value, 'subjectBaseline') ?? property(value, 'subject') ?? null,
    bodyBaseline: property(value, 'bodyBaseline') ?? property(value, 'body') ?? null,
    displayNameBaseline: property(value, 'displayNameBaseline') ?? property(value, 'displayName') ?? null,
    enabledBaseline: property(value, 'enabledBaseline') ?? (property(value, 'enabled') !== false),
    rawSubject: property(value, 'rawSubject') ?? null,
    rawBody: property(value, 'rawBody') ?? null,
    rawDisplayName: property(value, 'rawDisplayName') ?? null,
    hadOverride: Boolean(property(value, 'hadOverride') ?? property(value, 'overridden'))
  };
}

function snapshotSet(value) {
  return value && value.exists ? array(value.values) : [];
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const RULE_MODES = ['required', 'optional', 'hidden'];
const MESSAGE_BEHAVIORS = ['none', 'message', 'ebookMessage', 'eaudiobookMessage'];

function validateCustomRuleMap(value, description) {
  if (!isRecord(value)) throw new Error(`${description} must be an object.`);
  for (const [key, rule] of Object.entries(value)) {
    if (!key || !isRecord(rule) || !RULE_MODES.includes(property(rule, 'mode'))) {
      throw new Error(`${description} contains an unsupported field rule.`);
    }
    const labelOverride = customRuleLabel(rule);
    if (labelOverride !== null && typeof labelOverride !== 'string') {
      throw new Error(`${description} contains an invalid label override.`);
    }
  }
}

function validateSnapshotOptions(values, description) {
  const keys = new Set();
  for (const value of values) {
    const key = clean(property(value, 'id') ?? property(value, 'key'));
    const label = clean(property(value, 'label'));
    if (!isRecord(value) || !key || !label || keys.has(key.toLowerCase()) ||
        property(value, 'enabled') !== undefined && typeof property(value, 'enabled') !== 'boolean') {
      throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    }
    keys.add(key.toLowerCase());
  }
}

function validateCreatorSnapshot(values, description) {
  for (const value of values) {
    const creator = typeof value === 'string' ? value : isRecord(value) ? property(value, 'value') : null;
    if (typeof creator !== 'string' || !clean(creator)) {
      throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    }
  }
}

function validateProviders(values, description, libraryOverride = false) {
  const identities = new Set();
  for (const provider of values) {
    if (!isRecord(provider)) throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    const id = property(provider, 'id');
    // Raw library overrides reference the System provider by ID and inherit its key.
    const key = provider.key;
    if (!validPositiveIdentity(id) ||
        (!libraryOverride || key != null) && (typeof key !== 'string' || !key.trim()) ||
        property(provider, 'label') !== undefined && property(provider, 'label') !== null && typeof property(provider, 'label') !== 'string' ||
        property(provider, 'urlTemplate') !== undefined && property(provider, 'urlTemplate') !== null && typeof property(provider, 'urlTemplate') !== 'string' ||
        property(provider, 'isEnabled') !== undefined && property(provider, 'isEnabled') !== null && typeof property(provider, 'isEnabled') !== 'boolean') {
      throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    }
    const identity = String(id);
    if (identities.has(identity)) throw new Error(`The ${description} snapshot contains duplicate providers. Reload settings before saving.`);
    identities.add(identity);
  }
}

function validateFormats(values, description) {
  const codes = new Set();
  const ids = new Set();
  for (const format of values) {
    const code = clean(property(format, 'code'));
    const id = property(format, 'id');
    const behavior = property(format, 'messageBehavior');
    if (!isRecord(format) || !code || codes.has(code) || !validPositiveIdentity(id) || ids.has(String(id)) ||
        behavior != null && !MESSAGE_BEHAVIORS.includes(behavior) ||
        property(format, 'isEnabled') !== undefined && typeof property(format, 'isEnabled') !== 'boolean') {
      throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    }
    for (const name of ['title', 'author', 'identifier', 'publication']) {
      const mode = property(property(format, name), 'mode') ?? property(format, `${name}Mode`);
      if (mode != null && !RULE_MODES.includes(mode)) {
        throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
      }
    }
    codes.add(code);
    ids.add(String(id));
    if (property(format, 'customFields') !== undefined) {
      validateCustomRuleMap(property(format, 'customFields'), `${description} format ${code} customFields`);
    }
  }
}

function validateRawFormats(values, description, owner) {
  const overrides = values.filter(value => property(value, 'kind') === 'systemOverride');
  const owned = values.filter(value => property(value, 'kind') !== 'systemOverride');
  validateFormats(owned, description);
  if (owned.some(value => String(property(value, 'ownerOrganizationId')) !== owner ||
      property(value, 'kind') != null && property(value, 'kind') !== (owner === '1' ? 'system' : 'custom'))) {
    throw new Error(`The ${description} owner snapshot is malformed. Reload settings before saving.`);
  }
  const identities = new Set();
  for (const value of overrides) {
    const id = property(value, 'materialFormatId');
    if (owner === '1' || !validPositiveIdentity(id) || identities.has(String(id)) ||
        String(property(value, 'ownerOrganizationId')) !== '1' ||
        typeof property(value, 'version') !== 'string' || !clean(property(value, 'version')) ||
        property(value, 'code') !== null) {
      throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    }
    identities.add(String(id));
  }
}

function validateCollectionMetadata(stored, configured, libraryOverride, effective) {
  const byId = values => new Map(values.map(value => [String(property(value, 'id')), value]));
  const providers = byId(property(configured, 'providers'));
  const providerOverrides = byId(array(property(libraryOverride, 'providers')));
  const storedProviders = byId(property(stored, 'providers'));
  for (const value of property(effective, 'externalSearchProviders')) {
    const id = String(property(value, 'id'));
    const storedValue = storedProviders.get(id);
    const overridden = property(value, 'overridden');
    const key = property(value, 'key');
    const original = providers.get(id);
    const override = providerOverrides.get(id);
    const overrideKey = property(override, 'key');
    if (!original || !storedValue || key !== property(storedValue, 'key') || key !== property(original, 'key') ||
        overrideKey != null && key !== overrideKey || overridden !== Boolean(override) ||
        ['label', 'urlTemplate'].some(name => property(value, name) !== property(storedValue, name) ||
          property(value, name) !== (property(override, name) ?? property(original, name))) ||
        property(storedValue, 'overridden') !== overridden) {
      throw new Error('The effective provider override metadata snapshot is malformed. Reload settings before saving.');
    }
    providers.delete(id);
    providerOverrides.delete(id);
    storedProviders.delete(id);
  }
  if (providers.size || providerOverrides.size || storedProviders.size) {
    throw new Error('The effective provider override metadata snapshot is incomplete. Reload settings before saving.');
  }
  // Override row IDs have their own namespace. Join on the System format
  // reference and consume each original and stored identity exactly once.
  const owned = byId(property(configured, 'formats'));
  const overrides = new Map();
  for (const value of array(property(libraryOverride, 'formats'))) {
    if (property(value, 'kind') === 'systemOverride') {
      overrides.set(String(property(value, 'materialFormatId')), value);
    } else {
      const id = String(property(value, 'id'));
      if (owned.has(id)) throw new Error('The format identity snapshot is malformed. Reload settings before saving.');
      owned.set(id, value);
    }
  }
  const storedFormats = byId(property(stored, 'formats'));
  for (const value of property(effective, 'formats')) {
    const id = String(property(value, 'id'));
    const original = owned.get(id);
    const storedValue = storedFormats.get(id);
    const override = overrides.get(id);
    const owner = String(property(value, 'ownerOrganizationId'));
    const version = property(value, 'version');
    const overridden = property(value, 'overridden');
    const code = property(value, 'code');
    if (!original || !storedValue || override && owner !== '1' ||
        code !== property(original, 'code') || code !== property(storedValue, 'code') ||
        property(value, 'label') !== property(storedValue, 'label') ||
        property(value, 'label') !== (property(override, 'label') ?? property(original, 'label')) ||
        owner !== String(property(original, 'ownerOrganizationId')) ||
        owner !== String(property(storedValue, 'ownerOrganizationId')) ||
        typeof overridden !== 'boolean' || overridden !== Boolean(override) ||
        property(storedValue, 'overridden') !== overridden ||
        typeof version !== 'string' || !clean(version) ||
        version !== property(override || original, 'version') || version !== property(storedValue, 'version')) {
      throw new Error('The effective format owner, version, or override metadata snapshot is malformed. Reload settings before saving.');
    }
    // Stored columns resolve nullable overrides. The patron view also supplies
    // default modes and labels, including a default label for a blank pin.
    for (const name of ['title', 'author', 'identifier', 'publication']) {
      const expected = formatField(original, name, override);
      for (const projection of [storedValue, value]) {
        const actual = formatField(projection, name);
        if (actual.mode !== expected.mode || actual.label !== expected.label) {
          throw new Error('The format field rule snapshot is malformed. Reload settings before saving.');
        }
      }
    }
    for (const name of ['messageBehavior', 'message']) {
      const fallback = name === 'messageBehavior' ? 'none' : null;
      const expected = property(override, name) ?? property(original, name) ?? fallback;
      if ((property(storedValue, name) ?? fallback) !== expected || (property(value, name) ?? fallback) !== expected) {
        throw new Error('The format message rule snapshot is malformed. Reload settings before saving.');
      }
    }
    owned.delete(id);
    storedFormats.delete(id);
    overrides.delete(id);
  }
  if (owned.size || storedFormats.size || overrides.size) {
    throw new Error('The effective format metadata snapshot is incomplete. Reload settings before saving.');
  }
}

function validateTemplates(values, description, owner) {
  const keys = new Set();
  const templates = new Map();
  for (const template of values) {
    const id = stringId(property(template, 'id'));
    const key = property(template, 'templateKey');
    const organizationId = String(property(template, 'organizationId'));
    const source = property(template, 'sourceTemplateId');
    const sourceId = stringId(source);
    const custom = property(template, 'isCustom');
    // EmailTemplate has separate unique indexes for System keys, library
    // custom keys and overrides of a System source.
    const system = organizationId === '1';
    const override = !system && !custom;
    const identity = override ? `${organizationId}:source:${sourceId}` : `${organizationId}:key:${String(key).toLowerCase()}`;
    const name = property(template, 'displayName');
    const subject = property(template, 'subject') ?? property(template, 'subjectTemplate') ?? null;
    const body = property(template, 'body') ?? property(template, 'bodyTemplate') ?? null;
    if (!isRecord(template) || typeof key !== 'string' || key !== clean(key) || keys.has(identity) ||
        !validPositiveIdentity(property(template, 'id')) || templates.has(id) || !validPositiveIdentity(property(template, 'organizationId')) ||
        owner && organizationId !== owner || system && custom ||
        (override ? !validPositiveIdentity(source) : source != null) ||
        [name, subject, body].some(value => value != null && typeof value !== 'string') ||
        ['enabled', 'isCustom'].some(name => property(template, name) !== undefined && typeof property(template, name) !== 'boolean')) {
      throw new Error(`The ${description} snapshot is malformed. Reload settings before saving.`);
    }
    keys.add(identity);
    // Compare stored columns before the editor resolves inherited text and order.
    templates.set(id, { organizationId, key, sourceId, name, subject, body, custom,
      enabled: property(template, 'enabled'), sortOrder: property(template, 'sortOrder'), version: property(template, 'version') });
  }
  return templates;
}

function validateAutoClaimRules(values, formats) {
  const formatIds = new Set(formats.map(format => String(property(format, 'id'))));
  for (const rule of values) {
    const formatId = property(rule, 'materialFormatId') ?? property(rule, 'formatId');
    const staffId = property(rule, 'staffUserId');
    const active = property(rule, 'active');
    if (!isRecord(rule) || !validPositiveIdentity(formatId) || typeof active !== 'boolean' ||
        active && !formatIds.has(String(formatId)) ||
        (active || staffId != null) && !validPositiveIdentity(staffId)) {
      throw new Error('The auto-claim rule snapshot is malformed. Reload settings before saving.');
    }
  }
}

export function validateEditorSnapshot(data, system) {
  const stored = property(data, 'stored');
  const effective = property(data, 'effective');
  const configured = property(stored, 'configuredSystem');
  if (!isRecord(stored) || !isRecord(effective) || !isRecord(configured) ||
      !Array.isArray(property(effective, 'formats')) ||
      !Array.isArray(property(stored, 'customFields')) ||
      !Array.isArray(property(stored, 'autoClaimRules')) ||
      !Array.isArray(property(stored, 'formatRules')) ||
      !Array.isArray(property(configured, 'formats'))) {
    throw new Error('The settings snapshot is incomplete. Reload settings before saving.');
  }
  const libraryOverride = system ? null : property(stored, 'libraryOverride');
  if (!system && (!isRecord(libraryOverride) || !Array.isArray(property(libraryOverride, 'formats')))) {
    throw new Error('The selected library settings snapshot is incomplete. Reload settings before saving.');
  }
  if (!Array.isArray(property(configured, 'providers')) ||
      !Array.isArray(property(stored, 'providers')) ||
      !Array.isArray(property(effective, 'externalSearchProviders'))) {
    throw new Error('The provider settings snapshot is incomplete. Reload settings before saving.');
  }
  if (!Array.isArray(property(configured, 'templates')) || !Array.isArray(property(stored, 'templates'))) {
    throw new Error('The template settings snapshot is incomplete. Reload settings before saving.');
  }
  if (!system && (!Array.isArray(property(libraryOverride, 'providers')) ||
      !Array.isArray(property(libraryOverride, 'templates')))) {
    throw new Error('The selected library provider or template snapshot is incomplete. Reload settings before saving.');
  }
  for (const key of ['publicationOptions', 'commonCreators', 'allowedPatronCodeIds']) {
    const systemSet = property(configured, key);
    let librarySet = null;
    if (!isRecord(systemSet) || typeof property(systemSet, 'exists') !== 'boolean' ||
        !Array.isArray(property(systemSet, 'values'))) {
      throw new Error(`The system ${key} snapshot is incomplete. Reload settings before saving.`);
    }
    if (!system) {
      librarySet = property(libraryOverride, key);
      if (!isRecord(librarySet) || typeof property(librarySet, 'exists') !== 'boolean' ||
          !Array.isArray(property(librarySet, 'values'))) {
        throw new Error(`The selected library ${key} snapshot is incomplete. Reload settings before saving.`);
      }
    }
    // A replacement starts from the selected raw set. An explicit empty
    // override and an absent override have different effective values.
    const selected = snapshotSet(librarySet?.exists ? librarySet : systemSet);
    const compare = (view, expected, project = value => value, unordered = false) => {
      const values = property(view, key);
      if (values === undefined) return;
      const actual = array(values).map(project);
      if (unordered) actual.sort();
      if (!Array.isArray(values) || actual.length !== expected.length ||
          actual.some((value, index) => value !== expected[index])) {
        throw new Error(`The ${key} snapshot is malformed. Reload settings before saving.`);
      }
    };
    if (key === 'publicationOptions') {
      validateSnapshotOptions(property(systemSet, 'values'), `system ${key}`);
      if (!system) validateSnapshotOptions(property(librarySet, 'values'), `library ${key}`);
      const rows = property(stored, key);
      if (rows !== undefined) {
        const defaults = snapshotSet(systemSet);
        const all = [...defaults, ...snapshotSet(librarySet)];
        if (!Array.isArray(rows) || rows.length !== all.length || rows.some((row, index) =>
          String(property(row, 'organizationId')) !== String(index < defaults.length ? 1 : property(data, 'orgId')) ||
          property(row, 'id') !== property(all[index], 'id') || property(row, 'label') !== property(all[index], 'label') ||
          (property(row, 'enabled') !== false) !== (property(all[index], 'enabled') !== false))) {
          throw new Error('The stored publication options snapshot is malformed. Reload settings before saving.');
        }
      }
      compare(effective, selected.filter(row => property(row, 'enabled') !== false).map(row => property(row, 'label')));
    } else if (key === 'commonCreators') {
      validateCreatorSnapshot(property(systemSet, 'values'), `system ${key}`);
      if (!system) validateCreatorSnapshot(property(librarySet, 'values'), `library ${key}`);
      const creator = row => typeof row === 'string' ? row : property(row, 'value');
      compare(effective, selected.map(creator));
      // The stored list uses the System rows if the library has no rows.
      compare(stored, snapshotSet(librarySet).length ? selected.map(creator) : snapshotSet(systemSet).map(creator));
    } else {
      const code = row => normalizePatronCodeId(property(row, 'id') ?? row);
      const expected = selected.map(code).sort();
      compare(stored, expected, code, true);
      compare(effective, expected, code, true);
    }
  }
  for (const key of ['providers', 'formats', 'templates']) {
    if (!Array.isArray(property(stored, key))) {
      throw new Error(`The stored ${key} snapshot is incomplete. Reload settings before saving.`);
    }
  }
  if (!Array.isArray(property(effective, 'customFields'))) {
    throw new Error('The effective custom-field snapshot is incomplete. Reload settings before saving.');
  }
  for (const [collection, description] of [
    [property(configured, 'providers'), 'system provider'],
    [property(stored, 'providers'), 'stored provider'],
    [property(effective, 'externalSearchProviders'), 'effective provider']
  ]) validateProviders(collection, description);
  validateProviders(property(libraryOverride, 'providers') || [], 'library override provider', true);
  for (const [collection, description] of [
    [property(stored, 'formats'), 'stored format'],
    [property(effective, 'formats'), 'effective format']
  ]) validateFormats(collection, description);
  validateRawFormats(property(configured, 'formats'), 'system format', '1');
  if (!system) validateRawFormats(property(libraryOverride, 'formats'), 'library override format', String(property(data, 'orgId')));
  validateCollectionMetadata(stored, configured, libraryOverride, effective);
  const templates = validateTemplates(property(stored, 'templates'), 'stored template');
  for (const row of templates.values()) {
    if (!row.sourceId) continue;
    const source = templates.get(row.sourceId);
    if (source?.organizationId !== '1' || source.key !== row.key) {
      throw new Error('The template lineage snapshot is malformed. Reload settings before saving.');
    }
  }
  for (const scope of [configured, libraryOverride]) {
    if (!scope) continue;
    const owner = scope === configured ? '1' : String(property(data, 'orgId'));
    for (const [id, raw] of validateTemplates(property(scope, 'templates'), 'configured template', owner)) {
      const row = templates.get(id);
      if (!row || row.organizationId !== raw.organizationId || row.key !== raw.key || row.sourceId !== raw.sourceId || row.name !== raw.name ||
          row.subject !== raw.subject || row.body !== raw.body || row.enabled !== raw.enabled || row.sortOrder !== raw.sortOrder ||
          row.custom !== raw.custom || row.version !== raw.version) {
        throw new Error('The stored template snapshot is malformed. Reload settings before saving.');
      }
      templates.delete(id);
    }
  }
  if (templates.size) throw new Error('The configured template snapshot is incomplete. Reload settings before saving.');
  validateAutoClaimRules(property(stored, 'autoClaimRules'), property(effective, 'formats'));
  const origins = property(stored, 'origins');
  if (!Array.isArray(origins)) throw new Error('The embed-origin snapshot is incomplete. Reload settings before saving.');
  for (const origin of origins) {
    if (typeof origin !== 'string' || !clean(origin)) {
      throw new Error('The embed-origin snapshot is malformed. Reload settings before saving.');
    }
  }
  const patronCodeChoices = property(data, 'patronCodeChoices');
  if (!Array.isArray(patronCodeChoices)) {
    throw new Error('The patron-code choices snapshot is incomplete. Reload settings before saving.');
  }
  for (const choice of patronCodeChoices) {
    if (!isRecord(choice) || !normalizePatronCodeId(property(choice, 'id')) ||
        typeof property(choice, 'description') !== 'string') {
      throw new Error('The patron-code choices snapshot is malformed. Reload settings before saving.');
    }
  }

  const autoClaimStaff = property(data, 'autoClaimStaff');
  if (!Array.isArray(autoClaimStaff)) {
    throw new Error('The auto-claim staff snapshot is incomplete. Reload settings before saving.');
  }
  for (const staff of autoClaimStaff) {
    const id = property(staff, 'id');
    if (!isRecord(staff) || typeof id !== 'string' || !/^[1-9]\d*$/.test(id) ||
        !validPositiveIdentity(id) || typeof property(staff, 'label') !== 'string') {
      throw new Error('The auto-claim staff snapshot is malformed. Reload settings before saving.');
    }
  }

  const definitions = property(stored, 'customFields');
  const validateFields = values => {
    const fields = new Map(), ids = new Set();
    for (const fieldValue of values) {
      const id = property(fieldValue, 'id');
      const key = clean(property(fieldValue, 'key') ?? property(fieldValue, 'fieldKey'));
      const type = clean(property(fieldValue, 'type') ?? property(fieldValue, 'fieldType'));
      const options = property(fieldValue, 'options');
      if (!isRecord(fieldValue) || !key || fields.has(key) || !validPositiveIdentity(id) || ids.has(String(id)) ||
          property(fieldValue, 'enabled') !== undefined && typeof property(fieldValue, 'enabled') !== 'boolean' ||
          !['text', 'textarea', 'select'].includes(type) || !Array.isArray(options)) {
        throw new Error('The custom-field snapshot is malformed. Reload settings before saving.');
      }
      ids.add(String(id));
      const optionKeys = new Set(), enabledOptions = new Map();
      for (const option of options) {
        const optionKey = clean(property(option, 'id') ?? property(option, 'key'));
        if (!isRecord(option) || !optionKey || optionKeys.has(optionKey) ||
            typeof property(option, 'label') !== 'string' || !clean(property(option, 'label')) ||
            property(option, 'enabled') !== undefined && typeof property(option, 'enabled') !== 'boolean') {
          throw new Error('A custom-field option snapshot is malformed. Reload settings before saving.');
        }
        optionKeys.add(optionKey);
        if (property(option, 'enabled') !== false) enabledOptions.set(optionKey, property(option, 'label'));
      }
      fields.set(key, { id: String(id), type, label: property(fieldValue, 'label'),
        enabled: property(fieldValue, 'enabled') !== false, optionCount: optionKeys.size, enabledOptions });
    }
    return fields;
  };
  // The editor replaces all definitions. The patron projection includes only
  // enabled fields and their enabled options, with option keys local to a field.
  const fields = validateFields(definitions);
  const active = validateFields(property(effective, 'customFields'));
  for (const [key, field] of fields) {
    if (!field.enabled) continue;
    const current = active.get(key);
    if (!current?.enabled || field.id !== current.id || field.type !== current.type || field.label !== current.label ||
        field.enabledOptions.size !== current.optionCount ||
        [...field.enabledOptions].some(([id, label]) => !current.enabledOptions.has(id) || current.enabledOptions.get(id) !== label)) {
      throw new Error('The effective custom-field snapshot is malformed. Reload settings before saving.');
    }
    active.delete(key);
  }
  if (active.size) throw new Error('The stored custom-field snapshot is incomplete. Reload settings before saving.');

  const effectiveRules = new Map();
  for (const format of property(effective, 'formats')) {
    const code = clean(property(format, 'code'));
    if (!isRecord(format) || !code || !isRecord(property(format, 'customFields'))) {
      throw new Error('The effective format snapshot is incomplete. Reload settings before saving.');
    }
    effectiveRules.set(code, new Map(Object.entries(property(format, 'customFields'))));
  }
  const ruleCodes = new Set();
  for (const rule of property(stored, 'formatRules')) {
    const code = clean(property(rule, 'code'));
    if (!isRecord(rule) || !code || ruleCodes.has(code)) {
      throw new Error('The stored format-rule snapshot is malformed. Reload settings before saving.');
    }
    const projected = effectiveRules.get(code);
    if (!projected) {
      throw new Error('The effective format snapshot is incomplete. Reload settings before saving.');
    }
    ruleCodes.add(code);
    const customFields = property(rule, 'customFields');
    validateCustomRuleMap(customFields, `Format ${code} customFields`);
    for (const [key, storedRule] of Object.entries(customFields)) {
      const field = fields.get(key);
      if (!field) throw new Error('A stored format rule refers to a missing custom field. Reload settings before saving.');
      if (!field.enabled) continue;
      // Patron configuration omits disabled definitions and cannot require
      // a selection when none of the stored options are enabled.
      const mode = property(storedRule, 'mode');
      const expected = mode === 'required' && field.type === 'select' && !field.enabledOptions.size ? 'optional' : mode;
      const current = projected.get(key);
      if (property(current, 'mode') !== expected || customRuleLabel(current) !== customRuleLabel(storedRule)) {
        throw new Error('The effective custom-field rule snapshot is malformed. Reload settings before saving.');
      }
      projected.delete(key);
    }
  }
  if ([...effectiveRules.values()].some(rules => rules.size)) {
    throw new Error('The stored custom-field rule snapshot is incomplete. Reload settings before saving.');
  }

  const codeSnapshots = [
    property(configured, 'allowedPatronCodeIds'),
    property(libraryOverride, 'allowedPatronCodeIds')
  ];
  for (const [index, snapshot] of codeSnapshots.entries()) {
    if (index === 1 && system) continue;
    if (!isRecord(snapshot) || typeof property(snapshot, 'exists') !== 'boolean' ||
        !Array.isArray(property(snapshot, 'values'))) {
      throw new Error('The patron-code snapshot is malformed. Reload settings before saving.');
    }
    const ids = new Set();
    let idKind = null;
    for (const value of property(snapshot, 'values')) {
      const raw = typeof value === 'object' && value !== null ? property(value, 'id') : value;
      const currentKind = typeof raw;
      const id = normalizePatronCodeId(raw);
      if (!id || ids.has(id) || idKind !== null && idKind !== currentKind) {
        throw new Error('The patron-code snapshot contains an invalid or duplicate ID. Reload settings before saving.');
      }
      idKind = currentKind;
      ids.add(id);
    }
  }
}

function normalizePatronCodeId(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && value <= 2147483647 ? String(value) : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const numericValue = Number(text);
  return Number.isInteger(numericValue) && numericValue > 0 && numericValue <= 2147483647
    ? String(numericValue)
    : null;
}

function validPositiveIdentity(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return false;
  try {
    return BigInt(value.trim()) > 0n && BigInt(value.trim()) <= 9223372036854775807n;
  } catch {
    return false;
  }
}


export function createSettingsDomainEditors({ root, onChange = () => {}, onRetryCodes = () => {},
  canRemoveTemplate = () => true, onTemplatesRendered = () => {}, onTemplatePin = () => {}, onInvalidTemplate = () => {},
  confirmReset = async () => true, commonAuthorsFocusTarget }) {
  const events = new window.AbortController();
  let disposed = false;
  function listen(target, name, handler) {
    target?.addEventListener(name, event => { if (!disposed && target.isConnected !== false) return handler(event); }, { signal: events.signal });
  }
  function command(iconName, label, handler, disabled = false) {
    const button = element('button', {
      type: 'button',
      className: 'settings-icon-button',
      title: label,
      'aria-label': label,
      disabled
    }, [element('i', { className: `fa fa-${iconName}`, 'aria-hidden': 'true' })]);
    listen(button, 'click', handler);
    return button;
  }

  function actions(index, total, move, remove, context = '', kind = 'format rule') {
    const buttons = [
      command('chevron-up', context ? `Move ${context} up` : 'Move up', () => move(index, -1), index === 0),
      command('chevron-down', context ? `Move ${context} down` : 'Move down', () => move(index, 1), index === total - 1)
    ];
    if (remove) buttons.push(command('trash-o', context ? `Delete ${context}${kind ? ` ${kind}` : ''}` : 'Delete', () => remove(index)));
    buttons.forEach((button, position) => { button.dataset.rowAction = ['up', 'down', 'delete'][position]; });
    return element('div', { className: 'settings-row-actions' }, buttons);
  }

  const dom = {
    publication: root.querySelector('#publication-options-editor'),
    publicationInheritField: root.querySelector('#publication-options-inherit-field'),
    creators: root.querySelector('#common-creators-editor'),
    creatorsOptions: root.querySelector('#common-authors-options'),
    creatorsInheritField: root.querySelector('#common-creators-inherit-field'),
    codes: root.querySelector('#patron-codes-editor'),
    codeSearch: root.querySelector('#patron-code-picker'),
    codeOptions: root.querySelector('#patron-code-options'),
    scroller: root.querySelector('#settings-scroll'),
    codeSelection: root.querySelector('#patron-code-selection'),
    codeCount: root.querySelector('#patron-code-count'),
    codeConfigurationCount: root.querySelector('#patron-code-configuration-count'),
    codeAvailability: root.querySelector('#patron-code-availability'),
    codeRetry: root.querySelector('#patron-code-retry'),
    codeWarning: root.querySelector('#patron-code-warning'),
    codeEligibilityEnabled: root.querySelector('#patron-code-eligibility-enabled'),
    codesInheritField: root.querySelector('#patron-codes-inherit-field'),
    providers: root.querySelector('#external-search-provider-editor'),
    formats: root.querySelector('#material-formats-editor'),
    fields: root.querySelector('#additional-fields-editor'),
    rules: root.querySelector('#format-rules-editor'),
    ruleAvailability: root.querySelector('#format-rule-availability'),
    claims: root.querySelector('#format-claim-rules-editor'),
    templates: root.querySelector('#email-templates-editor')
  };
  const addButtons = {
    publication: root.querySelector('#add-publication-option'),
    creators: root.querySelector('#add-common-creator'),
    providers: root.querySelector('#add-provider'),
    formats: root.querySelector('#add-material-format'),
    fields: root.querySelector('#add-custom-field'),
    rules: root.querySelector('#add-format-rule'),
    claims: root.querySelector('#add-auto-claim-rule'),
    templates: root.querySelector('#add-email-template')
  };
  const state = {
    system: false,
    data: null,
    models: {},
    ruleRosterCodes: [],
    baseline: null,
    originalTemplates: [],
    templateOrderBaseline: [],
    deletedFormats: [],
    validationError: null,
    selectedCodes: [],
    codeHighlight: -1,
    codeLookupPending: false
  };
  // Disclosure state never participates in the settings snapshot or payload.
  const expandedRuleCodes = new Set();
  const rulePanelIds = new Map();
  // Reserve allocations until this accepted snapshot is replaced, including
  // deleted draft rows. A rename, redraw, failed save or retry never allocates.
  const reservedDraftKeys = new Set();
  const groupIntents = new Map(), groupOwned = new Map();
  const providerIntents = new Map(), formatIntents = new Map(), templateIntents = new Map();
  const displayed = new WeakMap();
  const formatColumns = ['label', 'sortOrder', 'isEnabled', 'messageBehavior', 'message',
    ...['title', 'author', 'identifier', 'publication'].flatMap(name => [`${name}.mode`, `${name}.label`])];

  function pinItem(intents, id, key) {
    const old = intents.get(id);
    const fields = old?.reset ? Object.fromEntries((intents === formatIntents ? formatColumns : ['label', 'urlTemplate', 'isEnabled'])
      .map(name => [name, 'reset'])) : { ...old?.fields };
    fields[key] = 'pin';
    intents.set(id, { reset: false, fields });
  }

  function itemOwned(accepted, intent, keys) {
    if (intent?.reset) return false;
    return keys.some(key => {
      const action = intent?.fields[key];
      if (action) return action === 'pin';
      const [group, part] = key.split('.');
      const rawKey = part ? `${group}${part[0].toUpperCase()}${part.slice(1)}` : key;
      return property(accepted, rawKey) !== null && property(accepted, rawKey) !== undefined;
    });
  }

  function controlStatus(control, status) {
    let wrapper = control.closest('.settings-inheritance-field');
    if (!wrapper) {
      const label = control.closest('label');
      wrapper = element('div', { className: 'settings-inheritance-field' });
      wrapper.hidden = label.hidden;
      label.hidden = false;
      label.before(wrapper); wrapper.append(label);
    }
    const previous = wrapper.querySelector(':scope > .settings-inheritance');
    const comparison = status?.querySelector('details.settings-system-comparison');
    if (comparison) comparison.open = Boolean(previous?.querySelector('details.settings-system-comparison')?.open);
    previous?.remove();
    if (status) wrapper.append(status);
  }

  function watchControl(control, changed) {
    const read = () => control.type === 'checkbox' ? control.checked : control.value;
    displayed.set(control, read());
    const edit = () => {
      const value = read();
      if (displayed.get(control) === value) return;
      displayed.set(control, value);
      changed();
      onChange();
    };
    listen(control, 'input', edit); listen(control, 'change', edit);
  }

  function systemFormat(code) {
    return normalizeFormats(property(systemConfig(state.data), 'formats')).find(value => value.code === code);
  }

  function rawFormat(code) {
    const source = systemFormat(code);
    return array(property(libraryConfig(state.data), 'formats')).find(value =>
      property(value, 'kind') === 'systemOverride' && stringId(property(value, 'materialFormatId')) === source?.id);
  }

  function formatRuleValue(code) {
    const source = systemFormat(code);
    return source ? normalizeRule({ ...source.fields, messageBehavior: source.messageBehavior, message: source.message, code }) : null;
  }

  function resetFormat(code, focusRule = false) {
    if (disposed || !systemFormat(code)) return;
    formatIntents.set(code, { reset: true, fields: {} });
    const formats = readFormats().map(value => value.code === code ? { ...value, ...systemFormat(code), version: value.version } : value);
    const rules = readRules().map(value => value.code === code ? { ...formatRuleValue(code), customFields: value.customFields } : value);
    renderFormats(formats); renderRules(rules); onChange({ resetLabel: `${ruleFormatLabel(code)} format and built-in rules` });
    if (focusRule) {
      [...dom.rules.querySelectorAll('[data-rule-code]')].find(row => row.dataset.ruleCode === code)?.querySelector('[data-rule-toggle]')?.focus();
    } else {
      [...dom.formats.querySelectorAll('[data-format-code]')].find(row => row.dataset.formatCode === code)
        ?.querySelector('[data-material-field="label"]')?.focus();
    }
  }

  function formatComparison(code, system = false) {
    const material = system ? systemFormat(code) : readFormats().find(value => value.code === code);
    const rule = system ? formatRuleValue(code) : readRules().find(value => value.code === code) || state.models.rules.find(value => value.code === code);
    return [material?.label, material?.isEnabled, material?.sortOrder, rule?.messageBehavior, rule?.message ?? '',
      ...['title', 'author', 'identifier', 'publication'].flatMap(name => [rule?.[name]?.mode, rule?.[name]?.label])];
  }

  function refreshFormatStatus(row, code) {
    row.querySelector(':scope > .settings-inheritance')?.remove();
    if (state.system || !systemFormat(code)) return;
    const intent = formatIntents.get(code), source = systemFormat(code);
    const accepted = rawFormat(code);
    const status = inheritanceStatus({ owned: itemOwned(accepted, intent, formatColumns),
      value: formatComparison(code), systemValue: formatComparison(code, true), pending: Boolean(intent), label: ruleFormatLabel(code), showComparison: false,
      resetKey: `format:${code}`, resetLabel: `${ruleFormatLabel(code)} → Format and built-in rules`,
      onReset: () => resetFormat(code) });
    row.append(status);
    for (const [selector, key] of [['[data-material-field="label"]', 'label'], ['[data-material-field="enabled"]', 'isEnabled']]) {
      const control = row.querySelector(selector), local = intent?.fields?.[key];
      const columnStatus = inheritanceStatus({ owned: intent?.reset ? false : local ? local === 'pin' : property(accepted, key) !== null && property(accepted, key) !== undefined,
        value: key === 'isEnabled' ? control.checked : control.value, systemValue: source[key], pending: Boolean(intent?.reset || local),
        resetKey: `format:${code}:${key}`, resetLabel: `${ruleFormatLabel(code)} → ${key === 'label' ? 'Label' : 'Shown'}`,
        label: `${ruleFormatLabel(code)} ${key === 'label' ? 'label' : 'visibility'}`, onReset: () => {
          const old = formatIntents.get(code);
          formatIntents.set(code, { reset: false, fields: { ...old?.fields, [key]: 'reset' } });
          if (key === 'isEnabled') control.checked = source[key]; else control.value = source[key];
          displayed.set(control, key === 'isEnabled' ? control.checked : control.value);
          refreshFormatStatus(row, code);
          for (const rule of dom.rules.querySelectorAll('[data-rule-code]')) if (rule.dataset.ruleCode === code) attachRuleInheritance(rule, readRules().find(value => value.code === code));
          onChange({ target: control, resetLabel: `${ruleFormatLabel(code)} ${key}` }); control.focus();
        } });
      columnStatus.dataset.materialStatus = key; controlStatus(control, columnStatus);
    }
  }

  function attachRuleInheritance(row, value) {
    if (state.system || !systemFormat(value.code)) return;
    const source = formatRuleValue(value.code), accepted = rawFormat(value.code), intent = formatIntents.get(value.code);
    for (const control of row.querySelectorAll('[data-rule-property], [data-format-field], [data-format-label]')) {
      const name = control.dataset.ruleProperty || `${control.dataset.formatField || control.dataset.formatLabel}.${control.dataset.formatField ? 'mode' : 'label'}`;
      const [group, propertyName] = name.split('.');
      const inherited = propertyName ? source[group][propertyName] : source[group];
      const rawKey = propertyName ? `${group}${propertyName[0].toUpperCase()}${propertyName.slice(1)}` : group;
      const local = intent?.fields?.[name];
      const owned = intent?.reset ? false : local ? local === 'pin' : property(accepted, rawKey) !== null && property(accepted, rawKey) !== undefined;
      const status = inheritanceStatus({ owned, value: control.value, systemValue: inherited ?? '',
        resetKey: `format:${value.code}:${name}`,
        pending: Boolean(intent?.reset || local), label: control.getAttribute('aria-label'), onReset: () => {
          const old = formatIntents.get(value.code);
          formatIntents.set(value.code, { reset: false, fields: { ...old?.fields, [name]: 'reset' } });
          control.value = inherited ?? ''; displayed.set(control, control.value);
          attachRuleInheritance(row, value);
          for (const formatRow of dom.formats.querySelectorAll('[data-format-code]')) refreshFormatStatus(formatRow, formatRow.dataset.formatCode);
          row.querySelector('[data-rule-property="messageBehavior"]')?.dispatchEvent(new window.Event('change', { bubbles: true }));
          onChange({ target: control, resetLabel: control.getAttribute('aria-label') });
          focusInheritancePreview(control, row.querySelector('[data-rule-toggle]'));
        } });
      status.dataset.ruleInheritance = name;
      controlStatus(control, status);
      if (!displayed.has(control)) watchControl(control, () => {
        pinItem(formatIntents, value.code, name);
        attachRuleInheritance(row, value);
        for (const formatRow of dom.formats.querySelectorAll('[data-format-code]')) refreshFormatStatus(formatRow, formatRow.dataset.formatCode);
      });
    }
    row.querySelector(':scope > .settings-inheritance')?.remove();
    const status = inheritanceStatus({ owned: itemOwned(accepted, intent, formatColumns),
      value: formatComparison(value.code), systemValue: formatComparison(value.code, true), pending: Boolean(intent), label: `${ruleFormatLabel(value.code)} format and built-in rules`, showComparison: false,
      resetKey: `format:${value.code}`, resetLabel: `${ruleFormatLabel(value.code)} → Format and built-in rules`,
      onReset: () => resetFormat(value.code, true) });
    row.append(status);
  }

  function inheritedGroup(name) {
    return groupIntents.has(name) ? groupIntents.get(name) === 'reset' : !groupOwned.get(name);
  }

  function markGroup(name) {
    if (state.system) return;
    groupIntents.set(name, 'pin');
    refreshGroupStatus(name);
  }

  function refreshGroupStatus(name) {
    const wrapper = name === 'publication' ? dom.publicationInheritField : name === 'creators' ? dom.creatorsInheritField : dom.codesInheritField;
    if (!wrapper) return;
    wrapper.hidden = state.system;
    if (state.system) { wrapper.replaceChildren(); return; }
    const current = name === 'publication' ? readPublication() : name === 'creators' ? readSetRows(dom.creators, 'creator') : readSelectedCodes();
    const label = name === 'publication' ? 'Publication options' : name === 'creators' ? 'Common creators' : 'Allowed patron codes';
    const comparison = values => name === 'publication' ? values.map(item => `${item.label}${item.enabled ? '' : ' (disabled)'}`) : values;
    const comparable = values => name === 'publication' ? values.map(item => [item.id, item.label, item.enabled])
      : name === 'codes' ? [...values].sort((left, right) => Number(left) - Number(right)) : values;
    const status = inheritanceStatus({ owned: !inheritedGroup(name), value: comparison(current),
      systemValue: comparison(setValues(name, true)), pending: groupIntents.has(name), label,
      resetKey: `set:${name}`, resetLabel: name === 'creators' ? 'Common creator list' : label,
      comparisonOpen: wrapper.querySelector('details.settings-system-comparison')?.open,
      matchesSystem: JSON.stringify(comparable(current)) === JSON.stringify(comparable(setValues(name, true))),
      onReset: async () => {
        const owner = state.data, stamp = readSnapshot();
        if (!await confirmReset(`${label}: replace the entire library selection with the System selection when you save. Library choices in this group will be removed; historical request selections are preserved.`) ||
            disposed || state.data !== owner || readSnapshot() !== stamp) return;
        groupIntents.set(name, 'reset');
        const values = setValues(name, true);
        // The System set may reuse IDs from the library with different raw labels.
        if (name === 'publication') state.models.publication = values;
        renderDomain(name, name === 'creators' ? values.map(value => ({ value })) : values);
        refreshGroupStatus(name);
        onChange({ resetLabel: label });
        focusInheritancePreview(name === 'codes' ? dom.codeSearch : addButtons[name], wrapper.querySelector('.settings-inheritance'));
      } });
    wrapper.replaceChildren(status);
  }

  function draftKey(prefix, existing) {
    for (const value of existing) reservedDraftKeys.add(String(value || '').toLowerCase());
    let key;
    do {
      key = `${prefix}${window.crypto.randomUUID().replaceAll('-', '')}`;
    } while (reservedDraftKeys.has(key.toLowerCase()));
    reservedDraftKeys.add(key.toLowerCase());
    return key;
  }

  function currentOrganizationId() {
    const value = property(state.data, 'orgId');
    return value === 'system' || value === undefined ? 1 : numeric(value, 1);
  }

  function creatorsOptionsHidden() {
    return Boolean(dom.creatorsOptions?.hidden);
  }

  function systemConfig(data) {
    return property(property(data, 'stored'), 'configuredSystem') || {};
  }

  function libraryConfig(data) {
    return property(property(data, 'stored'), 'libraryOverride') || {};
  }

  function effective(data, key, fallback = []) {
    return property(property(data, 'effective'), key) ?? fallback;
  }

  function useSet(key, system) {
    const systemValue = property(systemConfig(state.data), key);
    const libraryValue = property(libraryConfig(state.data), key);
    return system ? snapshotSet(systemValue) :
      libraryValue?.exists ? snapshotSet(libraryValue) : snapshotSet(systemValue);
  }

  function setValues(name, system) {
    const key = name === 'publication' ? 'publicationOptions' :
      name === 'creators' ? 'commonCreators' : 'allowedPatronCodeIds';
    const values = useSet(key, system);
    if (name === 'publication') return values.map(normalizeOption);
    if (name === 'creators') {
      return values.map(item => clean(typeof item === 'string' ? item : property(item, 'value'))).filter(Boolean);
    }
    return values.map(item => {
      const id = typeof item === 'string' || typeof item === 'number' ? item : property(item, 'id');
      return normalizePatronCodeId(id) ?? stringId(id);
    }).filter(Boolean);
  }

  function rowControls(row) {
    return [...row.querySelectorAll('[data-domain-editable]')];
  }

  function updateRowDisabled(row, disabled) {
    for (const control of rowControls(row)) control.disabled = disabled;
    for (const button of row.querySelectorAll('.settings-row-actions button')) button.disabled = disabled;
  }

  function updateCreatorRowsDisabled(container, disabled) {
    const rows = [...(container?.querySelectorAll('[data-domain-row]') || [])];
    for (const [index, row] of rows.entries()) {
      for (const control of rowControls(row)) control.disabled = disabled;
      for (const button of row.querySelectorAll('.settings-row-actions button')) {
        const action = button.dataset.rowAction;
        const atBoundary = (action === 'up' && index === 0) || (action === 'down' && index === rows.length - 1);
        button.disabled = disabled || atBoundary;
      }
    }
  }

  function setEditorControls(type, container) {
    const addButton = type === 'publication' ? addButtons.publication : addButtons.creators;
    if (type === 'creator') {
      updateCreatorRowsDisabled(container, false);
      if (addButton) addButton.disabled = false;
      return;
    }
    updateRowDisabled(container, false);
    if (addButton) addButton.disabled = false;
  }

  function focusSetRow(index, action) {
    const row = dom.creators.querySelectorAll('[data-domain-row]')[index];
    const target = action ? row?.querySelector(`[data-row-action="${action}"]`) : null;
    const input = row?.querySelector('input');
    const focusTarget = [target, input, addButtons.creators, commonAuthorsFocusTarget?.()].find(availableRowControl);
    focusTarget?.focus();
    if (!row || focusTarget !== input) return;
    row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    input.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function readCreatorRows() {
    // Local moves, additions and deletions rebuild the indexed actions. Keep
    // each field with its own help and correction, even for identical blanks.
    return [...dom.creators.querySelectorAll('input[data-domain-editable]')].map(input => ({ field: input.parentElement }));
  }

  function availableRowControl(control) {
    return control?.isConnected && !control.matches(':disabled, [readonly]') &&
      !control.closest('[hidden], [inert]') &&
      control.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
  }

  function captureSavedRowFocus() {
    const focus = document.activeElement;
    const row = focus?.closest('[data-domain-row]');
    const container = row?.parentElement;
    if (!container || ![dom.creators, dom.publication, dom.providers].includes(container)) return null;
    const provider = container === dom.providers;
    const controlSelector = '[data-domain-editable], button[data-row-action]' +
      (provider ? ', button.settings-use-system, .settings-system-comparison > summary' : '');
    if (!focus.matches(controlSelector)) return null;

    const creator = container === dom.creators;
    const primary = creator ? 'input[data-domain-editable]' : provider ? '[data-provider-field="label"]' : '[data-publication-field="label"]';
    const identityOf = creator ? item => item.querySelector(primary)?.dataset.savedCreator
      : item => provider ? item.dataset.providerId : item.dataset.optionId;
    const controlKey = control => control.dataset.rowAction || control.dataset.publicationField || control.dataset.providerField ||
      (provider ? `${control.localName}:${control.closest('[data-settings-reset-key]')?.dataset.settingsResetKey}` : 'creator');
    const identity = identityOf(row);
    const savedIdentities = creator ? state.models.creators :
      (provider ? state.models.providers : state.models.publication).map(item => stringId(item.id));
    // Only a unique identity from the accepted values survives draft edits and reordering.
    const wasSaved = identity && savedIdentities.filter(value => value === identity).length === 1;
    const key = controlKey(focus);
    return () => {
      if (!wasSaved) return null;
      const matches = [...container.querySelectorAll('[data-domain-row]')].filter(item => identityOf(item) === identity);
      if (matches.length !== 1) return null;
      const [targetRow] = matches;
      const target = [...targetRow.querySelectorAll(controlSelector)].find(control => controlKey(control) === key);
      return { row: targetRow, control: [target, targetRow.querySelector(primary)].find(availableRowControl) };
    };
  }

  function updateCodeWarning() {
    if (disposed) return;
    const empty = readSelectedCodes().length === 0;
    dom.codeWarning.hidden = !dom.codeEligibilityEnabled.checked || !empty;
    dom.codeWarning.textContent = empty && dom.codeEligibilityEnabled.checked
      ? 'No patron codes are selected. The current server policy allows all patron codes until at least one ID is selected.'
      : '';
  }

  function renderSetRows(container, values, type) {
    if (!container) return;
    container.replaceChildren();
    if (values.length === 0) {
      container.append(element('p', { className: 'settings-empty', text: 'No values configured.' }));
      setEditorControls('creator', container);
      refreshGroupStatus('creators');
      return;
    }
    for (const [index, item] of values.entries()) {
      let creatorField = item.field;
      if (!creatorField) {
        const input = element('input', { type: 'text', value: item.value,
          'data-saved-creator': item.savedValue, 'data-domain-editable': 'true' });
        watchControl(input, () => markGroup('creators'));
        creatorField = field('Creator', input);
      }
      const row = element('div', {
        className: type === 'creator' ? 'settings-editor-row settings-creator-row' : 'settings-editor-row',
        'data-domain-row': 'true'
      }, [
        creatorField,
        actions(index, values.length, (from, offset) => {
          if (type === 'creator' && creatorsOptionsHidden()) return;
          const next = from + offset;
          if (next < 0 || next >= values.length) return;
          const current = readCreatorRows();
          markGroup('creators');
          [current[from], current[next]] = [current[next], current[from]];
          renderSetRows(container, current, type);
          if (type === 'creator') focusSetRow(next, offset < 0 ? 'up' : 'down');
          onChange();
        }, from => {
          if (type === 'creator' && creatorsOptionsHidden()) return;
          const current = readCreatorRows();
          markGroup('creators');
          current.splice(from, 1);
          renderSetRows(container, current, type);
          onChange();
          if (type === 'creator') focusSetRow(Math.min(from, current.length - 1));
        })
      ]);
      container.append(row);
    }
    setEditorControls('creator', container);
    refreshGroupStatus('creators');
  }

  function readSetRows(container, type) {
    return [...(container?.querySelectorAll('[data-domain-row]') || [])]
      .map(row => clean(row.querySelector('select, input')?.value));
  }

  function readSelectedCodes() {
    return [...state.selectedCodes];
  }

  function codesInherited() {
    return !state.system && inheritedGroup('codes');
  }

  function codeChoices() {
    const choices = new Map();
    for (const choice of array(property(state.data, 'patronCodeChoices'))) {
      const id = normalizePatronCodeId(property(choice, 'id'));
      if (id && !choices.has(id)) {
        choices.set(id, { id, label: `${clean(property(choice, 'description')) || 'Patron code'} (${id})` });
      }
    }
    return byDisplayLabel([...choices.values()], choice => choice.label, choice => choice.id);
  }

  function availableCodes() {
    const term = dom.codeSearch.value.trim().toLocaleLowerCase();
    return codeChoices().filter(choice => !state.selectedCodes.includes(choice.id) &&
      choice.label.toLocaleLowerCase().includes(term));
  }

  function closeCodePicker() {
    dom.codeOptions.hidden = true;
    dom.codeSearch.setAttribute('aria-expanded', 'false');
    if (state.codeHighlight >= 0) highlightCode(-1);
  }

  function positionCodePicker(reveal = false) {
    if (disposed) return;
    const active = activeCodeOption();
    if (document.activeElement !== dom.codeSearch || !dom.codeSearch.getClientRects().length) return;
    const pane = root.classList.contains('bounded') ? dom.scroller : null;
    if (!positionSettingsPicker(dom.codeSearch, dom.codeOptions, pane, reveal)) closeCodePicker();
    else if (active) activeCodeOption();
  }

  function highlightCode(index) {
    const options = [...dom.codeOptions.querySelectorAll('[role="option"]')];
    state.codeHighlight = options.length && index >= 0 ? index % options.length : -1;
    for (const [position, option] of options.entries()) {
      option.setAttribute('aria-selected', String(position === state.codeHighlight));
    }
    const active = options[state.codeHighlight];
    if (active) {
      dom.codeSearch.setAttribute('aria-activedescendant', active.id);
      scrollPickerOption(dom.codeOptions, active);
    } else {
      dom.codeSearch.removeAttribute('aria-activedescendant');
    }
  }

  function activeCodeOption() {
    if (state.codeHighlight < 0) return null;
    const active = dom.codeOptions.querySelector('[aria-selected="true"]');
    const pane = root.classList.contains('bounded') ? dom.scroller : null;
    if (isPickerOptionVisible(dom.codeOptions, active, pane)) return active;
    highlightCode(-1);
    return null;
  }

  function renderCodeOptions() {
    if (dom.codeSearch.disabled) return;
    dom.codeOptions.replaceChildren();
    const choices = availableCodes();
    for (const choice of choices) {
      const option = element('div', { id: `patron-code-option-${choice.id}`, role: 'option',
        'aria-selected': 'false', text: choice.label });
      // Keep DOM focus on the combobox for mouse and touch selection.
      listen(option, 'pointerdown', event => event.preventDefault());
      listen(option, 'click', () => {
        if (dom.codeSearch.disabled || !availableCodes().some(value => value.id === choice.id)) return;
        markGroup('codes');
        renderCodes([...state.selectedCodes, choice.id]);
        dom.codeSearch.value = '';
        closeCodePicker();
        dom.codeSearch.focus({ preventScroll: true });
        onChange();
        positionCodePicker(true);
      });
      dom.codeOptions.append(option);
    }
    dom.codeAvailability.textContent = choices.length ? `${choices.length} available patron codes.` : 'No matching patron codes.';
    dom.codeOptions.hidden = choices.length === 0;
    dom.codeSearch.setAttribute('aria-expanded', String(choices.length > 0));
    highlightCode(-1);
    positionCodePicker(true);
  }

  function renderCodes(values) {
    state.selectedCodes = [...values];
    if (!dom.codes || !dom.codeSelection) return;
    const focusedChip = dom.codes.contains(document.activeElement)
      ? document.activeElement.closest('[data-code-id]')?.dataset.codeId : null;
    // The form's existing draft tracking observes this value, never picker text or focus.
    dom.codeSelection.value = JSON.stringify([...values].sort((left, right) => Number(left) - Number(right)));
    dom.codes.replaceChildren();
    const choices = codeChoices();
    const inherited = codesInherited();
    for (const [index, id] of values.entries()) {
      const label = choices.find(choice => choice.id === id)?.label || `Unavailable code (${id})`;
      const remove = element('button', { type: 'button', className: 'settings-picker-remove',
        'aria-label': `Remove ${label}`, text: '×' });
      listen(remove, 'click', () => {
        if (!state.selectedCodes.includes(id)) return;
        markGroup('codes');
        renderCodes(state.selectedCodes.filter(value => value !== id));
        const buttons = [...dom.codes.querySelectorAll('button')];
        const fallback = !dom.codeSearch.disabled ? dom.codeSearch
          : !dom.codeRetry.disabled ? dom.codeRetry
          : dom.codeEligibilityEnabled;
        (buttons[Math.min(index, buttons.length - 1)] || fallback).focus();
        onChange();
      });
      dom.codes.append(element('li', { 'data-code-id': id }, [element('span', { text: label }), remove]));
    }
    dom.codeCount.textContent = `${values.length} patron ${values.length === 1 ? 'code' : 'codes'} selected${inherited ? ' (using system IDs)' : ''}.`;
    dom.codeConfigurationCount.textContent = `${values.length} allowed patron ${values.length === 1 ? 'code' : 'codes'} configured · Restriction disabled` +
      (property(state.data, 'patronCodeChoicesUnavailable') ? ' · Catalog unavailable' : '');
    dom.codeSearch.disabled = state.codeLookupPending || Boolean(property(state.data, 'patronCodeChoicesUnavailable'));
    dom.codeRetry.hidden = !property(state.data, 'patronCodeChoicesUnavailable');
    dom.codeRetry.disabled = state.codeLookupPending;
    dom.codeAvailability.textContent = state.codeLookupPending ? 'Loading patron codes…' : property(state.data, 'patronCodeChoicesUnavailable')
      ? 'Patron-code lookup unavailable. Saved selections are preserved. Retry to add codes.'
      : '';
    closeCodePicker();
    updateCodeWarning();
    refreshGroupStatus('codes');
    if (focusedChip) {
      const button = [...dom.codes.children].find(chip => chip.dataset.codeId === focusedChip)?.querySelector('button');
      if (button && !button.disabled) button.focus();
    }
  }

  function renderPublication(values) {
    if (!dom.publication) return;
    const savedLabels = new Map(state.models.publication.map(option => [option.id, option.label]));
    dom.publication.replaceChildren();
    if (values.length === 0) dom.publication.append(element('p', { className: 'settings-empty', text: 'No publication options configured.' }));
    for (const [index, value] of values.entries()) {
      const label = element('input', { type: 'text', value: value.label, 'data-publication-field': 'label', 'data-domain-editable': 'true' });
      const enabled = element('input', { type: 'checkbox', checked: value.enabled, 'data-publication-field': 'enabled', 'data-domain-editable': 'true' });
      const row = element('div', { className: 'settings-editor-row settings-option-row', 'data-domain-row': 'true',
        'data-option-id': value.id, 'data-option-label': savedLabels.get(value.id) }, [
        field('Label', label),
        element('label', { className: 'settings-domain-check' }, [enabled, element('span', { text: 'Enabled' })]),
        actions(index, values.length, (from, offset) => reorder('publication', from, offset), from => remove('publication', from), 'publication option', '')
      ]);
      const refreshNames = () => {
        const context = `${clean(label.value) || 'Untitled'}, publication option ${index + 1}`;
        label.setAttribute('aria-label', `Label for ${context}`);
        enabled.setAttribute('aria-label', `Enabled for ${context}`);
        const names = [`Move ${context} up`, `Move ${context} down`, `Delete ${context}`];
        [...row.querySelectorAll('.settings-row-actions button')].forEach((button, position) => {
          button.title = names[position];
          button.setAttribute('aria-label', names[position]);
        });
      };
      listen(label, 'input', refreshNames);
      listen(label, 'change', refreshNames);
      refreshNames();
      dom.publication.append(row);
      watchControl(label, () => markGroup('publication'));
      watchControl(enabled, () => markGroup('publication'));
    }
    setEditorControls('publication', dom.publication);
    const inherited = false;
    [...dom.publication.querySelectorAll('[data-domain-row]')].forEach((row, index) => {
      row.querySelector('[data-row-action="up"]').disabled = inherited || index === 0;
      row.querySelector('[data-row-action="down"]').disabled = inherited || index === values.length - 1;
    });
    refreshGroupStatus('publication');
  }

  function readPublication() {
    return [...(dom.publication?.querySelectorAll('[data-domain-row]') || [])].map((row, index) => ({
      id: stringId(row.dataset.optionId),
      label: replacementText(row.querySelector('[data-publication-field="label"]')?.value, row.dataset.optionLabel),
      enabled: Boolean(row.querySelector('[data-publication-field="enabled"]')?.checked),
      sortOrder: (index + 1) * 10
    }));
  }

  function renderProviders(values) {
    if (!dom.providers) return;
    dom.providers.replaceChildren();
    if (values.length === 0) dom.providers.append(element('p', { className: 'settings-empty', text: 'No providers configured.' }));
    for (const [index, value] of values.entries()) {
      const id = stringId(value.id);
      const enabled = element('input', { type: 'checkbox', checked: value.isEnabled, 'data-provider-field': 'isEnabled', 'data-domain-editable': 'true' });
      const row = element('div', {
        className: 'settings-editor-row settings-provider-row',
        'data-domain-row': 'true',
        'data-provider-id': id || '',
        'data-provider-key': value.key || '',
        'data-provider-sort-order': numeric(value.sortOrder, (index + 1) * 10)
      }, [
        field('Label', element('input', { type: 'text', value: value.label || '', 'data-provider-field': 'label', 'data-domain-editable': 'true' })),
        field('URL template', element('input', { type: 'url', value: value.urlTemplate || '', 'data-provider-field': 'urlTemplate', 'data-domain-editable': 'true' })),
        element('label', { className: 'settings-domain-check' }, [enabled, element('span', { text: 'Enabled' })]),
        state.system ? actions(index, values.length, (from, offset) => reorder('providers', from, offset), from => remove('providers', from)) : null
      ]);
      dom.providers.append(row);
      if (!state.system) {
        const inherited = array(property(systemConfig(state.data), 'providers')).find(item => stringId(property(item, 'id')) === id);
        const accepted = array(property(libraryConfig(state.data), 'providers')).find(item => stringId(property(item, 'id')) === id);
        const refresh = () => {
          row.querySelector(':scope > .settings-inheritance')?.remove();
          const intent = providerIntents.get(id);
          const current = readProviders().find(item => item.id === id);
          const compare = item => [property(item, 'label'), property(item, 'urlTemplate'), property(item, 'isEnabled')];
          const owned = itemOwned(accepted, intent, ['label', 'urlTemplate', 'isEnabled']);
          row.append(inheritanceStatus({ owned,
            value: compare(current), systemValue: compare(inherited), pending: Boolean(intent), label: value.label || value.key, showComparison: false,
            resetKey: `provider:${id}`, resetLabel: `${value.label || inherited?.label} → Entire provider`,
            onReset: () => {
              providerIntents.set(id, { reset: true, fields: {} });
              const currentValues = readProviders().map(item => item.id === id ? { ...item, ...inherited } : item);
              renderProviders(currentValues); onChange({ resetLabel: value.label || 'Provider' });
              [...dom.providers.querySelectorAll('[data-provider-id]')].find(item => item.dataset.providerId === id)?.querySelector('input')?.focus();
            } }));
          for (const [position, [key, fieldLabel]] of [['label', 'Label'], ['urlTemplate', 'URL template'], ['isEnabled', 'Enabled']].entries()) {
            const control = row.querySelectorAll('input')[position], local = intent?.fields?.[key];
            const savedOverride = property(accepted, key) !== null && property(accepted, key) !== undefined;
            if (!owned && !local && !(intent?.reset && savedOverride)) {
              controlStatus(control, null);
              continue;
            }
            const status = inheritanceStatus({ owned: intent?.reset ? false : local ? local === 'pin' : savedOverride,
              value: key === 'isEnabled' ? control.checked : control.value, systemValue: property(inherited, key), pending: Boolean(intent?.reset || local),
              resetKey: `provider:${id}:${key}`, resetLabel: `${value.label || inherited?.label} → ${fieldLabel}`,
              label: `${value.label || value.key} ${key}`, onReset: () => {
                const old = providerIntents.get(id);
                providerIntents.set(id, { reset: false, fields: { ...old?.fields, [key]: 'reset' } });
                if (key === 'isEnabled') control.checked = property(inherited, key); else control.value = property(inherited, key) ?? '';
                displayed.set(control, key === 'isEnabled' ? control.checked : control.value);
                refresh(); onChange({ target: control, resetLabel: `${value.label || 'Provider'} ${key}` }); control.focus();
              } });
            status.dataset.providerStatus = key; controlStatus(control, status);
          }
        };
        [...row.querySelectorAll('input')].forEach((control, position) => watchControl(control, () => {
          pinItem(providerIntents, id, ['label', 'urlTemplate', 'isEnabled'][position]); refresh();
        }));
        refresh();
      }
    }
  }

  function readProviders() {
    return [...(dom.providers?.querySelectorAll('[data-domain-row]') || [])].map((row, index) => {
      const inputs = [...row.querySelectorAll('input')];
      return {
        id: stringId(row.dataset.providerId),
        key: row.dataset.providerKey,
        label: inputs[0]?.value ?? '',
        urlTemplate: inputs[1]?.value ?? '',
        isEnabled: Boolean(row.querySelector('input[type="checkbox"]')?.checked),
        sortOrder: numeric(row.dataset.providerSortOrder, (index + 1) * 10),
        overridden: state.system || !providerIntents.get(row.dataset.providerId)?.reset &&
          (Boolean(providerIntents.get(row.dataset.providerId)) || Boolean(state.models.providers.find(value => value.id === row.dataset.providerId)?.overridden)),
        reset: !state.system && Boolean(providerIntents.get(row.dataset.providerId)?.reset)
      };
    });
  }

  function fieldPair(name, value, format) {
    const group = element('div', { className: 'settings-format-field-group' });
    const readable = name.charAt(0).toUpperCase() + name.slice(1);
    const mode = select([
      { value: 'required', label: 'Required' },
      { value: 'optional', label: 'Optional' },
      { value: 'hidden', label: 'Hidden' }
    ], value.mode, {
      'data-format-field': name,
      'data-domain-editable': 'true',
      'aria-label': `${readable} requirement for ${format}`
    });
    const label = element('input', {
      type: 'text',
      value: value.label || '',
      'data-format-label': name,
      'data-domain-editable': 'true',
      'aria-label': `${readable} patron-facing label for ${format}`
    });
    group.append(element('strong', { className: 'settings-format-field-name', text: readable }),
      field('Requirement', mode), field('Patron-facing label', label));
    return group;
  }

  function renderFormats(values) {
    if (!dom.formats) return;
    dom.formats.replaceChildren();
    if (values.length === 0) dom.formats.append(element('p', { className: 'settings-empty', text: 'No material formats configured.' }));
    for (const [index, value] of values.entries()) {
      const custom = value.ownerOrganizationId === currentOrganizationId() && !state.system;
      const label = element('input', { type: 'text', value: value.label, 'data-material-field': 'label', 'data-domain-editable': 'true' });
      const enabled = element('input', { type: 'checkbox', checked: value.isEnabled, 'data-material-field': 'enabled', 'data-domain-editable': 'true' });
      const row = element('div', {
        className: 'settings-editor-row settings-format-row',
        'data-domain-row': 'true',
        'data-format-id': value.id || '',
        'data-format-code': value.code,
        'data-format-owner': value.ownerOrganizationId,
        'data-format-version': value.version || '',
        'data-format-sort-order': value.sortOrder
      }, [
        field('Label', label),
        element('label', { className: 'settings-domain-check' }, [enabled, element('span', { text: 'Shown' })]),
        actions(
          index,
          values.length,
          (from, offset) => reorder('formats', from, offset),
          custom ? from => removeFormat(from) : null
        )
      ]);
      const refreshNames = () => {
        for (const rule of dom.rules?.querySelectorAll('[data-rule-code]') || []) refreshRuleFormatName(rule);
      };
      listen(label, 'input', refreshNames);
      listen(label, 'change', refreshNames);
      dom.formats.append(row);
      if (custom && validPositiveIdentity(value.id)) {
        row.append(element('span', { className: 'settings-customized settings-owned-item', text: 'Library format' }));
      }
      if (!state.system && !custom) {
        for (const [control, key] of [[label, 'label'], [enabled, 'isEnabled']]) watchControl(control, () => {
          pinItem(formatIntents, value.code, key); refreshFormatStatus(row, value.code);
          for (const rule of dom.rules.querySelectorAll('[data-rule-code]')) if (rule.dataset.ruleCode === value.code) attachRuleInheritance(rule, readRules().find(item => item.code === value.code));
        });
        refreshFormatStatus(row, value.code);
      }
    }
    updateRuleAvailability();
  }

  function eligibleRuleFormats(values = readRules()) {
    const represented = new Set(values.map(rule => rule.code));
    return readFormats().filter(format => !represented.has(format.code));
  }

  function updateRuleAvailability() {
    if (!addButtons.rules || !dom.ruleAvailability) return;
    const formats = readFormats();
    const available = eligibleRuleFormats();
    const message = formats.length === 0
      ? 'Add a material format before adding a rule.'
      : available.length === 0
        ? 'All available formats already have rules.'
        : '';
    addButtons.rules.disabled = available.length === 0;
    dom.ruleAvailability.textContent = message;
    dom.ruleAvailability.hidden = !message;
  }

  function removeFormat(index) {
    const values = readFormats();
    const item = values[index];
    if (!item || state.system || String(item.ownerOrganizationId) !== String(currentOrganizationId())) return;
    if (!item.id && !canRedrawRules()) return;
    if (item.id) state.deletedFormats.push({ id: item.id, version: item.version || '' });
    values.splice(index, 1);
    renderFormats(values);
    if (!item.id) {
      const rules = readRules().filter(rule => rule.code !== item.code);
      state.ruleRosterCodes = state.ruleRosterCodes.filter(code => code !== item.code);
      renderRules(rules);
    }
    (dom.formats.querySelectorAll('[data-domain-row]')[Math.min(index, values.length - 1)]
      ?.querySelector('[data-material-field="label"]') || addButtons.formats)?.focus();
    onChange();
  }

  function readFormats() {
    return [...(dom.formats?.querySelectorAll('[data-domain-row]') || [])].map((row, index) => {
      const owner = numeric(row.dataset.formatOwner, 1);
      const code = clean(row.dataset.formatCode);
      return {
        id: stringId(row.dataset.formatId),
        version: stringId(row.dataset.formatVersion),
        code,
        ownerOrganizationId: owner,
        label: row.querySelector('[data-material-field="label"]')?.value ?? '',
        sortOrder: numeric(row.dataset.formatSortOrder, (index + 1) * 10),
        isEnabled: Boolean(row.querySelector('[data-material-field="enabled"]')?.checked),
        overridden: state.system || owner === currentOrganizationId() || !formatIntents.get(code)?.reset &&
          (Boolean(formatIntents.get(code)) || Boolean(rawFormat(code))),
        reset: !state.system && owner !== currentOrganizationId() && Boolean(formatIntents.get(code)?.reset)
      };
    });
  }

  function renderFields(values) {
    if (!dom.fields) return;
    dom.fields.replaceChildren();
    if (!state.system && values.length === 0) dom.fields.append(element('p', { className: 'settings-empty', text: 'No custom fields configured.' }));
    for (const [index, value] of values.entries()) {
      const row = element('div', {
        className: 'settings-editor-row settings-custom-field-row',
        'data-domain-row': 'true',
        'data-field-id': value.id || '',
        'data-field-key': value.key
      }, [
        field('Label', element('input', { type: 'text', value: value.label, 'data-custom-field': 'label', 'data-domain-editable': 'true' })),
        field('Type', select([
          { value: 'text', label: 'Text' },
          { value: 'textarea', label: 'Long text' },
          { value: 'select', label: 'Select' }
        ], value.type, { 'data-custom-field': 'type', 'data-domain-editable': 'true' })),
        field('Help text', element('input', { type: 'text', value: value.helpText || '', 'data-custom-field': 'helpText', 'data-domain-editable': 'true' })),
        element('label', { className: 'settings-domain-check' }, [element('input', { type: 'checkbox', checked: value.enabled, 'data-custom-field': 'enabled', 'data-domain-editable': 'true' }), element('span', { text: 'Enabled' })]),
        element('div', { className: 'settings-custom-options', 'data-options-editor': 'true' }),
        actions(index, values.length, (from, offset) => reorder('fields', from, offset), from => remove('fields', from))
      ]);
      const optionsEditor = row.querySelector('[data-options-editor]');
      if (validPositiveIdentity(value.id)) {
        row.append(element('span', { className: 'settings-customized settings-owned-item', text: 'Library field' }));
      }
      renderFieldOptions(optionsEditor, value.options, value.type === 'select');
      listen(row.querySelector('select'), 'change', event => {
        optionsEditor.hidden = event.target.value !== 'select';
        onChange();
      });
      // Definition labels and enabled status affect the draft rule summary too.
      for (const control of [row.querySelector('[data-custom-field="label"]'), row.querySelector('[data-custom-field="enabled"]')]) {
        listen(control, 'input', () => refreshRuleDefinitions());
        listen(control, 'change', () => refreshRuleDefinitions());
      }
      dom.fields.append(row);
    }
  }

  function renderFieldOptions(container, values, visible) {
    if (!container) return;
    container.hidden = !visible;
    container.replaceChildren(element('strong', { text: 'Select options' }));
    for (const [index, value] of values.entries()) {
      const row = element('div', { className: 'settings-option-subrow', 'data-option-row': 'true', 'data-option-id': value.id }, [
        element('input', { type: 'text', value: value.label, 'data-option-field': 'label', 'data-domain-editable': 'true', 'aria-label': 'Option label' }),
        element('label', { className: 'settings-domain-check' }, [element('input', { type: 'checkbox', checked: value.enabled, 'data-option-field': 'enabled', 'data-domain-editable': 'true' }), element('span', { text: 'Enabled' })]),
        command('trash-o', 'Delete option', () => {
          const current = readFields();
          const parent = container.closest('[data-domain-row]');
          const fieldIndex = [...dom.fields.querySelectorAll('[data-domain-row]')].indexOf(parent);
          current[fieldIndex].options.splice(index, 1);
          renderFields(current);
          focusFieldOption(current[fieldIndex].key, Math.min(index, current[fieldIndex].options.length - 1));
          onChange();
        })
      ]);
      container.append(row);
    }
    const add = element('button', { type: 'button', className: 'secondary-button' }, [element('i', { className: 'fa fa-plus', 'aria-hidden': 'true' }), ' Add option']);
    listen(add, 'click', () => {
      const current = readFields();
      const parent = container.closest('[data-domain-row]');
      const fieldIndex = [...dom.fields.querySelectorAll('[data-domain-row]')].indexOf(parent);
      const fieldValue = current[fieldIndex];
      const accepted = state.models.fields.find(item => item.key === fieldValue.key)?.options || [];
      fieldValue.options.push({ id: draftKey('option_', [...accepted, ...fieldValue.options].map(item => item.id)), label: 'New option', enabled: true, sortOrder: (fieldValue.options.length + 1) * 10 });
      renderFields(current);
      focusFieldOption(fieldValue.key, fieldValue.options.length - 1);
      onChange();
    });
    container.append(add);
  }

  function focusFieldOption(key, index) {
    const row = [...dom.fields.querySelectorAll('[data-domain-row]')].find(item => item.dataset.fieldKey === key);
    (row?.querySelectorAll('[data-option-field="label"]')[index] ||
      row?.querySelector('[data-options-editor] > button'))?.focus();
  }

  // Single-line inputs strip CR and LF. A replacement must retain the accepted
  // text when the displayed value hasn't changed, including after reordering.
  function replacementText(value, saved) {
    return typeof saved === 'string' && value === saved.replace(/[\r\n]/g, '') ? saved : clean(value);
  }

  function readFields() {
    return [...(dom.fields?.querySelectorAll('[data-domain-row]') || [])].map((row, index) => {
      const key = clean(row.dataset.fieldKey);
      const saved = state.models.fields.find(item => item.key === key);
      return {
        id: stringId(row.dataset.fieldId),
        key,
        label: replacementText(row.querySelector('[data-custom-field="label"]')?.value, saved?.label),
        type: row.querySelector('[data-custom-field="type"]')?.value || 'text',
        helpText: replacementText(row.querySelector('[data-custom-field="helpText"]')?.value, saved?.helpText),
        enabled: Boolean(row.querySelector('[data-custom-field="enabled"]')?.checked),
        sortOrder: (index + 1) * 10,
        options: [...row.querySelectorAll('[data-option-row]')].map((option, optionIndex) => {
          const id = stringId(option.dataset.optionId);
          const original = saved?.options.find(item => item.id === id);
          return {
            id,
            label: replacementText(option.querySelector('[data-option-field="label"]')?.value, original?.label),
            enabled: Boolean(option.querySelector('[data-option-field="enabled"]')?.checked),
            sortOrder: (optionIndex + 1) * 10
          };
        })
      };
    });
  }

  function updateRuleSummary(row) {
    const enabledKeys = new Set(readFields().filter(item => item.enabled).map(item => item.key));
    const controls = [...row.querySelectorAll('[data-format-field]'),
      ...[...row.querySelectorAll('[data-custom-rule-key]')]
        .filter(group => enabledKeys.has(group.dataset.customRuleKey))
        .map(group => group.querySelector('[data-custom-rule-property="mode"]'))];
    const counts = { required: 0, optional: 0, hidden: 0 };
    for (const control of controls) {
      if (control && Object.hasOwn(counts, control.value)) counts[control.value] += 1;
    }
    const summary = row.querySelector('[data-rule-summary]');
    const text = `${counts.required} required · ${counts.optional} optional · ${counts.hidden} hidden`;
    if (summary.textContent !== text) summary.textContent = text;
  }

  function refreshRuleDefinitions() {
    const fields = new Map(readFields().map(item => [item.key, item]));
    for (const row of dom.rules?.querySelectorAll('[data-rule-code]') || []) {
      for (const group of row.querySelectorAll('[data-custom-rule-key]')) {
        const definition = fields.get(group.dataset.customRuleKey);
        const label = definition?.label || `Retired field (${group.dataset.customRuleKey})`;
        group.querySelector('.settings-custom-rule-name').textContent = label;
        const savedRule = Object.hasOwn(state.models.savedCustomFieldRules.get(row.dataset.ruleCode) || {}, group.dataset.customRuleKey);
        const ownership = savedRule ? 'Library rule' : '';
        const availability = !definition ? 'Retired field — saved rule retained' : !definition.enabled ? 'Disabled field — not shown to patrons' : '';
        group.querySelector('.settings-custom-rule-status').textContent = [ownership, availability].filter(Boolean).join(' · ');
      }
      refreshRuleFormatName(row);
      updateRuleSummary(row);
    }
  }

  function ruleFormatLabel(code) {
    const format = readFormats().find(item => item.code === code);
    const label = format?.reset
      ? property(array(property(systemConfig(state.data), 'formats')).find(item => property(item, 'code') === code), 'label')
      : format?.label;
    return clean(label) || 'Unresolved material format';
  }

  function refreshRuleFormatName(row) {
    const label = ruleFormatLabel(row.dataset.ruleCode);
    const rows = [...dom.rules.querySelectorAll('[data-rule-code]')];
    const duplicates = rows.filter(item => ruleFormatLabel(item.dataset.ruleCode) === label);
    const context = duplicates.length > 1 ? `${label}, format ${rows.indexOf(row) + 1}` : label;
    row.querySelector('.settings-rule-identity strong').textContent = label;
    const toggle = row.querySelector('[data-rule-toggle]');
    toggle.setAttribute('aria-label', `${toggle.getAttribute('aria-expanded') === 'true' ? 'Collapse' : 'Expand'} ${context} format rules`);
    for (const [property, name] of [['messageBehavior', 'Message behavior'], ['message', 'Message']]) {
      row.querySelector(`[data-rule-property="${property}"]`)?.setAttribute('aria-label', `${name} for ${context}`);
    }
    for (const name of ['title', 'author', 'identifier', 'publication']) {
      const readable = name.charAt(0).toUpperCase() + name.slice(1);
      row.querySelector(`[data-format-field="${name}"]`)?.setAttribute('aria-label', `${readable} requirement for ${context}`);
      row.querySelector(`[data-format-label="${name}"]`)?.setAttribute('aria-label', `${readable} patron-facing label for ${context}`);
    }
    for (const group of row.querySelectorAll('[data-custom-rule-key]')) {
      const fieldLabel = group.querySelector('.settings-custom-rule-name').textContent;
      for (const [property, name] of [['mode', 'mode'], ['labelOverride', 'label override']]) {
        group.querySelector(`[data-custom-rule-property="${property}"]`)
          ?.setAttribute('aria-label', `${fieldLabel} ${name} for ${context}`);
      }
    }
    const actions = [`Move ${context} up`, `Move ${context} down`, `Delete ${context} format rule`];
    [...row.querySelectorAll('.settings-row-actions button')].forEach((button, index) => {
      button.title = actions[index];
      button.setAttribute('aria-label', actions[index]);
    });
  }

  function renderRules(values) {
    if (!dom.rules) return;
    const focused = document.activeElement;
    const focusedRow = dom.rules.contains(focused) ? focused.closest('[data-rule-code]') : null;
    const focusedIndex = [...dom.rules.children].indexOf(focusedRow);
    const focusedCode = focusedRow?.dataset.ruleCode;
    const focusedName = focused?.getAttribute('aria-label');
    const focusedAction = focused?.dataset.rowAction;
    const codes = new Set(values.map(value => value.code));
    for (const code of expandedRuleCodes) {
      if (!codes.has(code)) expandedRuleCodes.delete(code);
    }
    for (const code of rulePanelIds.keys()) {
      if (!codes.has(code)) rulePanelIds.delete(code);
    }
    dom.rules.replaceChildren();
    if (values.length === 0) dom.rules.append(element('p', { className: 'settings-empty', text: 'No format rules configured.' }));
    const customFields = readFields();
    const customFieldHelp = state.system
      ? 'Each library sets its own custom field requirements for each format.'
      : customFields.length === 0 ? 'Add a field under Custom fields before setting requirements by format.' : '';
    for (const [index, value] of values.entries()) {
      const formatLabel = ruleFormatLabel(value.code);
      const formatContext = formatLabel;
      if (!rulePanelIds.has(value.code)) rulePanelIds.set(value.code, `format-rule-panel-${++nextRulePanelId}`);
      const panelId = rulePanelIds.get(value.code);
      const toggle = element('button', { type: 'button', className: 'settings-rule-toggle',
        'aria-controls': panelId, 'aria-describedby': `${panelId}-summary`, 'data-rule-toggle': 'true' }, [
        element('span', { className: 'settings-rule-chevron', 'aria-hidden': 'true', text: '›' }),
        element('span', { className: 'settings-rule-identity' }, [
          element('strong', { text: formatLabel })
        ]),
        element('span', { id: `${panelId}-summary`, className: 'settings-rule-summary', 'data-rule-summary': 'true',
          role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' })
      ]);
      const customFieldsByKey = new Map(customFields.map(item => [item.key, item]));
      const customFieldKeys = [...customFields.map(item => item.key)];
      for (const key of Object.keys(value.customFields || {})) {
        if (!customFieldsByKey.has(key)) customFieldKeys.push(key);
      }
      // Keep the entire panel mounted, including while hidden: collection and
      // fail-closed completeness validation read these exact draft controls.
      const panel = element('div', { id: panelId, className: 'settings-rule-details' }, [
        element('fieldset', { className: 'settings-rule-section' }, [
          element('legend', { text: 'Message behavior' }),
          field('Message behavior', select([
            { value: 'none', label: 'No message' },
            { value: 'message', label: 'Use message' },
            { value: 'ebookMessage', label: 'eBook message' },
            { value: 'eaudiobookMessage', label: 'eAudiobook message' }
          ], value.messageBehavior, { 'data-rule-property': 'messageBehavior', 'data-domain-editable': 'true', 'aria-label': `Message behavior for ${formatContext}` })),
          field('Message', element('textarea', { rows: '3', 'data-rule-property': 'message', 'data-domain-editable': 'true', 'aria-label': `Message for ${formatContext}` }, [value.message || '']))
        ]),
        element('fieldset', { className: 'settings-rule-section' }, [element('legend', { text: 'Field requirements' }),
          element('div', { className: 'settings-rule-fields' }, ['title', 'author', 'identifier', 'publication'].map(name => fieldPair(name, value[name], formatContext)))
        ]),
        element('fieldset', { className: 'settings-rule-section' }, [
          element('legend', { text: 'Custom field rules' }),
          customFieldHelp ? element('p', { className: 'field-help', text: customFieldHelp }) : null,
          element('div', { className: 'settings-rule-custom-fields' }, customFieldKeys.map(key => {
            const fieldValue = customFieldsByKey.get(key);
            const fieldLabel = fieldValue?.label || `Retired field (${key})`;
            const current = Object.hasOwn(value.customFields, key) ? value.customFields[key] : { mode: 'hidden', labelOverride: null };
            return element('div', { className: 'settings-custom-rule-row', 'data-custom-rule-key': key }, [
              element('strong', { className: 'settings-custom-rule-name', text: fieldLabel }),
              element('span', { className: 'settings-custom-rule-status' }),
              field('Requirement', select([
                { value: 'hidden', label: 'Hidden' },
                { value: 'optional', label: 'Optional' },
                { value: 'required', label: 'Required' }
              ], current.mode, { 'data-custom-rule-property': 'mode', 'data-domain-editable': 'true',
                'aria-label': `${fieldLabel} mode for ${formatContext}` })),
              field('Patron-facing label override', element('input', { type: 'text', value: current.labelOverride || '', placeholder: 'Label override',
                'data-custom-rule-property': 'labelOverride', 'data-domain-editable': 'true',
                'aria-label': `${fieldLabel} label override for ${formatContext}` }))
            ]);
          }))
        ])
      ]);
      const row = element('div', { className: 'settings-editor-row settings-rule-row', 'data-domain-row': 'true', 'data-rule-code': value.code }, [
        element('div', { className: 'settings-rule-heading' }, [toggle,
          actions(index, values.length, (from, offset) => reorder('rules', from, offset), from => remove('rules', from), formatContext)]), panel
      ]);
      const updateExpansion = () => {
        const expanded = expandedRuleCodes.has(row.dataset.ruleCode);
        panel.hidden = !expanded;
        toggle.setAttribute('aria-expanded', String(expanded));
        refreshRuleFormatName(row);
      };
      updateExpansion();
      listen(toggle, 'click', () => {
        const code = row.dataset.ruleCode;
        if (expandedRuleCodes.has(code)) expandedRuleCodes.delete(code);
        else expandedRuleCodes.add(code);
        updateExpansion();
      });
      const behavior = row.querySelector('[data-rule-property="messageBehavior"]');
      const updateMessage = () => {
        const control = row.querySelector('[data-rule-property="message"]');
        const usesMessage = behavior.value !== 'none';
        (control.closest('.settings-inheritance-field') || control.closest('label')).hidden = !usesMessage;
        control.disabled = !usesMessage;
      };
      updateMessage();
      listen(behavior, 'change', updateMessage);
      dom.rules.append(row);
      attachRuleInheritance(row, value);
    }
    refreshRuleDefinitions();
    for (const row of dom.formats.querySelectorAll('[data-format-code]')) refreshFormatStatus(row, row.dataset.formatCode);
    updateRuleAvailability();
    if (focusedRow) {
      const rows = [...dom.rules.querySelectorAll('[data-rule-code]')];
      const retainedRow = rows.find(item => item.dataset.ruleCode === focusedCode);
      const row = retainedRow || rows[Math.min(focusedIndex, rows.length - 1)];
      const action = [...(retainedRow?.querySelectorAll('.settings-row-actions button') || [])]
        .find(button => !button.disabled && (focusedAction
          ? button.dataset.rowAction === focusedAction : button.getAttribute('aria-label') === focusedName));
      const target = action || row?.querySelector('[data-rule-toggle]') || addButtons.rules;
      if (target?.disabled) dom.ruleAvailability?.focus();
      else target?.focus();
    }
  }

  function readRules() {
    return [...(dom.rules?.querySelectorAll('[data-domain-row]') || [])].map(row => {
      const result = { code: row.dataset.ruleCode };
      for (const control of row.querySelectorAll('[data-rule-property]')) result[control.dataset.ruleProperty] = control.value;
      for (const group of row.querySelectorAll('[data-format-field]')) {
        const name = group.dataset.formatField;
        const label = row.querySelector(`[data-format-label="${name}"]`)?.value || '';
        result[name] = { mode: group.value, label };
      }
      const groups = row.querySelectorAll('[data-custom-rule-key]');
      result.customFields = Object.fromEntries([...groups].map(group => {
        const key = group.dataset.customRuleKey;
        const label = group.querySelector('[data-custom-rule-property="labelOverride"]')?.value;
        const saved = customRuleLabel(state.models.savedCustomFieldRules.get(result.code)?.[key]);
        return [key, {
          mode: group.querySelector('[data-custom-rule-property="mode"]')?.value || 'hidden',
          labelOverride: replacementText(label, saved)
        }];
      }));
      return result;
    });
  }

  function renderClaims(values) {
    if (!dom.claims) return;
    dom.claims.replaceChildren();
    const formats = readFormats().filter(item => item.id);
    const staff = array(property(state.data, 'autoClaimStaff') ?? property(state.data, 'staffUsers'));
    const formatLabels = formats.map(item => item.label || 'Unresolved material format');
    const formatOptions = formats.map((item, index) => ({
      value: item.id,
      label: formatLabels.filter(label => label === formatLabels[index]).length > 1
        ? formatLabels[index] + ', format ' + (index + 1) : formatLabels[index]
    }));
    for (const [index, value] of values.entries()) {
      const formatId = stringId(property(value, 'materialFormatId') ?? property(value, 'formatId'));
      const staffId = stringId(property(value, 'staffUserId') ?? property(value, 'staffId'));
      const staffOptions = byDisplayLabel(staff.map(item => ({ value: stringId(property(item, 'id')), label: property(item, 'label') || property(item, 'displayName') || `Staff ${property(item, 'id')}` })).filter(item => item.value), item => item.label, item => item.value);
      if (staffId && !staffOptions.some(item => item.value === staffId)) staffOptions.unshift({ value: staffId, label: `Staff ${staffId}` });
      const savedId = property(value, 'id');
      const row = element('div', { className: 'settings-editor-row', 'data-domain-row': 'true', 'data-claim-id': savedId }, [
        field('Format', select(formatOptions, formatId, { 'data-domain-editable': 'true' })),
        field('Auto-claim staff', select(staffOptions, staffId, { 'data-domain-editable': 'true' })),
        actions(index, values.length, (from, offset) => reorder('claims', from, offset), from => remove('claims', from))
      ]);
      if (validPositiveIdentity(savedId)) {
        row.append(element('span', { className: 'settings-customized settings-owned-item', text: 'Library rule' }));
      }
      dom.claims.append(row);
    }
    if (!state.system && values.length === 0) dom.claims.append(element('p', { className: 'settings-empty', text: 'No active auto-claim rules configured.' }));
  }

  function readClaims(includeId = false) {
    return [...(dom.claims?.querySelectorAll('[data-domain-row]') || [])].map(row => {
      const selects = [...row.querySelectorAll('select')];
      return {
        ...(includeId ? { id: row.dataset.claimId } : {}),
        materialFormatId: stringId(selects[0]?.value) || '',
        staffUserId: stringId(selects[1]?.value) || '',
        active: true
      };
    });
  }

  function templateEditorValues(data) {
    const raw = array(state.system
      ? property(systemConfig(data), 'templates')
      : property(property(data, 'stored'), 'templates'));
    const systemRows = raw
      .filter(item => stringId(property(item, 'organizationId')) === '1')
      .filter(item => !BUILTIN_TEMPLATE_KEYS.has(clean(property(item, 'templateKey'))));
    if (state.system) return systemRows.map(normalizeTemplate).sort(compareTemplateOrder);

    const organizationId = String(currentOrganizationId());
    const libraryRows = raw.filter(item => stringId(property(item, 'organizationId')) === organizationId);
    const lineage = systemRows.map((source, index) => {
      const system = normalizeTemplate(source, index);
      const overrideRaw = libraryRows.find(item =>
        !Boolean(property(item, 'isCustom')) &&
        stringId(property(item, 'sourceTemplateId')) === system.id
      );
      const override = overrideRaw ? normalizeTemplate(overrideRaw, index) : null;
      return {
        ...system,
        id: override?.id || system.id,
        version: override?.version || system.version,
        sourceTemplateId: system.id,
        displayName: override?.displayName ?? system.displayName,
        subject: hasTemplateText(override?.subject) ? override.subject : system.subject,
        body: hasTemplateText(override?.body) ? override.body : system.body,
        enabled: system.enabled && (!override || override.enabled),
        isCustom: false,
        overridden: Boolean(override),
        hadOverride: Boolean(override),
        rawSubject: override?.subject ?? null,
        rawBody: override?.body ?? null,
        rawDisplayName: override?.displayName ?? null,
        rawEnabled: override?.enabled === false ? false : null,
        inheritedSubject: system.subject,
        inheritedBody: system.body,
        inheritedDisplayName: system.displayName,
        inheritedEnabled: system.enabled,
        displayNameBaseline: override?.displayName ?? system.displayName,
        enabledBaseline: system.enabled && (!override || override.enabled)
      };
    });
    const custom = libraryRows
      .filter(item => Boolean(property(item, 'isCustom')))
      .map(normalizeTemplate);
    // Sending choices order System sources and Library custom records together.
    // A Library content override does not own its source's order.
    return lineage.concat(custom).sort(compareTemplateOrder);
  }

  function compareTemplateIds(left, right) {
    const leftId = left.sourceTemplateId || left.id;
    const rightId = right.sourceTemplateId || right.id;
    if (!leftId || !rightId) return leftId ? -1 : rightId ? 1 : 0;
    const first = BigInt(leftId), second = BigInt(rightId);
    return first < second ? -1 : first > second ? 1 : 0;
  }

  function compareTemplateOrder(left, right) {
    return left.sortOrder - right.sortOrder || compareTemplateIds(left, right);
  }

  function movedTemplateSortOrder(values, index, offset) {
    const next = index + offset;
    if (next < 0 || next >= values.length) return null;
    const ordered = [...values];
    [ordered[index], ordered[next]] = [ordered[next], ordered[index]];
    const moved = ordered[next], before = ordered[next - 1], after = ordered[next + 1];
    const minimum = before ? before.sortOrder + (compareTemplateIds(moved, before) < 0 ? 1 : 0) : -2147483648;
    const maximum = after ? after.sortOrder - (compareTemplateIds(moved, after) > 0 ? 1 : 0) : 2147483647;
    return minimum <= maximum ? Math.max(minimum, Math.min(moved.sortOrder, maximum)) : null;
  }

  function orderSystemTemplateBlock(values, first, last) {
    // Tied System rows may need more than one changed rank. Expand only as
    // far as necessary; unrelated records outside this block remain untouched.
    for (let size = last - first + 1; size <= values.length; size++) {
      for (let start = Math.max(0, last - size + 1); start <= Math.min(first, values.length - size); start++) {
        const end = start + size - 1;
        const minimum = start ? values[start - 1].sortOrder +
          (compareTemplateIds(values[start], values[start - 1]) < 0 ? 1 : 0) : -2147483648;
        const maximum = end < values.length - 1 ? values[end + 1].sortOrder -
          (compareTemplateIds(values[end], values[end + 1]) > 0 ? 1 : 0) : 2147483647;
        if (maximum - minimum < size - 1) continue;
        const base = Math.max(minimum, Math.min(values[start].sortOrder, maximum - size + 1));
        for (let offset = 0; offset < size; offset++) values[start + offset].sortOrder = base + offset;
        return;
      }
    }
  }

  function renderTemplates(values) {
    if (!dom.templates) return;
    const existing = new Map([...dom.templates.querySelectorAll('[data-domain-row]')]
      .map(row => [row.dataset.templateUiId, row]));
    const focused = dom.templates.contains(document.activeElement) ? document.activeElement : null;
    dom.templates.querySelector('.settings-empty')?.remove();
    if (values.length === 0) dom.templates.append(element('p', { className: 'settings-empty', text: 'No named templates configured.' }));
    for (const [index, value] of values.entries()) {
      const uiId = value.uiId || `template-row-${++nextTemplateRowId}`;
      if (existing.has(uiId)) {
        const row = existing.get(uiId);
        existing.delete(uiId);
        row.dataset.templateSortOrder = String(value.sortOrder ?? 0);
        updateTemplateRowActions(row, index, values);
        dom.templates.append(row);
        continue;
      }
      const lineage = !value.isCustom && !state.system;
      const row = element('div', {
        className: 'settings-editor-row settings-template-row',
        'data-domain-row': 'true',
        'data-template-ui-id': uiId,
        'data-template-sort-order': value.sortOrder ?? 0,
        'data-template-baseline-sort-order': value.sortOrder ?? 0,
        'data-template-id': stringId(value.id) || '',
        'data-template-key': value.templateKey,
        'data-template-version': stringId(value.version) || '',
        'data-template-source-id': stringId(value.sourceTemplateId) || '',
        'data-template-kind': value.isCustom ? 'custom' : lineage ? 'lineage' : 'system',
        'data-template-had-override': value.hadOverride ? 'true' : 'false',
        'data-template-baseline-subject': value.subjectBaseline || '',
        'data-template-baseline-body': value.bodyBaseline || '',
        'data-template-baseline-display-name': value.displayNameBaseline || '',
        'data-template-baseline-enabled': value.enabledBaseline ? 'true' : 'false'
      }, [
        field('Display name', element('input', {
          type: 'text',
          className: 'template-display-name',
          value: value.displayName || '',
          'data-domain-editable': 'true'
        })),
        field('Subject', element('input', {
          type: 'text',
          className: 'template-subject',
          'data-template-field': 'subject',
          value: value.subject || '',
          'data-domain-editable': 'true'
        })),
        field('Body', element('textarea', {
          rows: '5',
          className: 'template-body',
          'data-template-field': 'body',
          'data-domain-editable': 'true'
        }, [value.body || ''])),
        element('label', { className: 'settings-domain-check' }, [element('input', {
          type: 'checkbox',
          className: 'template-enabled',
          checked: value.enabled !== false,
          'data-domain-editable': 'true'
        }), element('span', { text: 'Enabled' })]),
        element('p', { className: 'field-help settings-template-order-help', hidden: 'true' }),
        actions(index, values.length, (_, offset) => reorder('templates', templateRowIndex(row), offset), value.isCustom ? () => {
          const currentIndex = templateRowIndex(row);
          if (canRemoveTemplate(readTemplates()[currentIndex])) remove('templates', currentIndex);
        } : !value.id ? () => remove('templates', templateRowIndex(row)) : null)
      ]);
      row.dataset.templateBaselineSubject = row.querySelector('.template-subject').value;
      row.dataset.templateBaselineBody = row.querySelector('.template-body').value;
      row.dataset.templateBaselineDisplayName = clean(row.querySelector('.template-display-name').value) || '';
      row.dataset.templateBaselineEnabled = String(row.querySelector('.template-enabled').checked);
      dom.templates.append(row);
      if (lineage) attachTemplateInheritance(row, value);
      updateTemplateRowActions(row, index, values);
    }
    for (const row of existing.values()) row.remove();
    onTemplatesRendered();
    if (focused?.isConnected) {
      const target = focused.disabled ? focused.closest('[data-domain-row]')?.querySelector('[data-template-toggle]') : focused;
      target?.focus({ preventScroll: true });
    }
  }

  function attachTemplateInheritance(row, value) {
    const id = row.dataset.templateUiId;
    const fields = ['displayName', 'subject', 'body', 'enabled'];
    const fieldLabels = ['Display name', 'Subject', 'Message body', 'Enabled'];
    const selectors = ['.template-display-name', '.template-subject', '.template-body', '.template-enabled'];
    const intent = templateIntents.get(id);
    const resetKey = `template:${value.sourceTemplateId}`;
    const rawValue = name => value[`raw${name[0].toUpperCase()}${name.slice(1)}`];
    const inheritedValue = name => value[`inherited${name[0].toUpperCase()}${name.slice(1)}`] ?? '';
    const inheritedDisplay = name => {
      if (name === 'enabled') return Boolean(inheritedValue(name));
      const control = row.querySelector(selectors[fields.indexOf(name)]).cloneNode(false);
      control.value = inheritedValue(name);
      return control.value;
    };
    const preview = name => {
      const control = row.querySelector(selectors[fields.indexOf(name)]);
      if (name === 'enabled') control.checked = Boolean(inheritedValue(name));
      else control.value = inheritedValue(name);
      displayed.set(control, control.type === 'checkbox' ? control.checked : control.value);
    };
    for (const [index, name] of fields.entries()) {
      const control = row.querySelector(selectors[index]);
      const fieldResetKey = `${resetKey}:${name}`;
      const local = intent?.fields?.[name];
      const comparisonOpen = row.querySelector(`[data-template-status="${name}"] .settings-system-comparison`)?.open;
      row.querySelector(`[data-template-status="${name}"]`)?.remove();
      const owned = intent?.reset ? false : local ? local === 'pin' : rawValue(name) != null;
      const status = inheritanceStatus({ owned,
        value: name === 'enabled' ? control.checked : control.value,
        systemValue: inheritedDisplay(name), comparisonOpen,
        resetKey: fieldResetKey, resetLabel: fieldLabels[index],
        pending: Boolean(intent?.reset || local), label: `${value.displayName} ${name}`, onReset: () => {
          const old = templateIntents.get(id);
          templateIntents.set(id, { reset: false, fields: { ...old?.fields, [name]: 'reset' } });
          preview(name); attachTemplateInheritance(row, value); onTemplatesRendered();
          onChange({ target: control, resetKey: fieldResetKey, resetLabel: `${value.displayName} ${name}` });
          control.focus();
        } });
      status.dataset.templateStatus = name;
      const field = control.closest('.settings-template-field');
      if (field) field.append(status);
      else control.closest('label')?.after(status);
      if (!displayed.has(control)) watchControl(control, () => {
        const old = templateIntents.get(id);
        const next = old?.reset ? Object.fromEntries(fields.map(key => [key, 'reset'])) : { ...old?.fields };
        next[name] = 'pin';
        templateIntents.set(id, { reset: false, fields: next });
        onTemplatePin(fieldResetKey, resetKey);
        attachTemplateInheritance(row, value);
      });
    }
    row.querySelector('[data-template-item-status]')?.remove();
    const current = fields.map((name, index) => {
      const control = row.querySelector(selectors[index]); return name === 'enabled' ? control.checked : control.value;
    });
    const status = inheritanceStatus({ owned: !intent?.reset && fields.some(name =>
      intent?.fields?.[name] ? intent.fields[name] === 'pin' : rawValue(name) != null),
      value: current, systemValue: fields.map(inheritedDisplay), pending: Boolean(intent), label: `${value.displayName} template`, showComparison: false,
      resetKey, resetLabel: 'Entire template',
      onReset: () => {
        templateIntents.set(id, { reset: true, fields: {} });
        fields.forEach(preview); attachTemplateInheritance(row, value); onTemplatesRendered();
        onChange({ resetKey, resetLabel: `${value.displayName} template` });
        row.querySelector('.template-display-name')?.focus();
      } });
    status.dataset.templateItemStatus = 'true';
    (row.querySelector('.settings-template-admin') || row).append(status);
  }

  function templateRowIndex(row) {
    return [...dom.templates.querySelectorAll('[data-domain-row]')].indexOf(row);
  }

  function updateTemplateRowActions(row, index, values) {
    const inherited = row.dataset.templateKind === 'lineage';
    const buttons = row.querySelectorAll('.settings-row-actions button');
    const blockedUp = !state.system && !inherited && index > 0 && movedTemplateSortOrder(values, index, -1) === null;
    const blockedDown = !state.system && !inherited && index < values.length - 1 && movedTemplateSortOrder(values, index, 1) === null;
    buttons[0].disabled = inherited || index === 0 || blockedUp;
    buttons[1].disabled = inherited || index === values.length - 1 || blockedDown;
    const help = row.querySelector('.settings-template-order-help');
    help.hidden = !inherited && !blockedUp && !blockedDown;
    help.textContent = inherited ? 'Template order is managed at System level.'
      : 'Some positions follow inherited template order. Change that order at System level.';
  }

  function templateValue(row, role, value) {
    const source = state.models.templates.find(item => item.id === row.dataset.templateId);
    if (!source) return value;
    const intent = templateIntents.get(row.dataset.templateUiId);
    const field = intent?.fields[role];
    if (row.dataset.templateKind === 'lineage') {
      if (intent?.reset || field === 'reset' || field === 'pin' && !hasTemplateText(value)) {
        return (role === 'subject' ? source.inheritedSubject : source.inheritedBody) ?? '';
      }
      if (field === 'pin') return value;
    }
    const display = role === 'subject' ? row.dataset.templateBaselineSubject : row.dataset.templateBaselineBody;
    return value === display ? source[role] ?? '' : value;
  }

  function readTemplates() {
    const rows = [...(dom.templates?.querySelectorAll('[data-domain-row]') || [])];
    return rows.map(row => {
      const lineage = row.dataset.templateKind === 'lineage';
      const currentSubject = row.querySelector('.template-subject')?.value ?? null;
      const currentBody = row.querySelector('.template-body')?.value ?? null;
      const currentDisplayName = clean(row.querySelector('.template-display-name')?.value);
      const currentEnabled = Boolean(row.querySelector('.template-enabled')?.checked);
      const baselineSubject = row.dataset.templateBaselineSubject;
      const baselineBody = row.dataset.templateBaselineBody;
      const baselineDisplayName = clean(row.dataset.templateBaselineDisplayName);
      const baselineEnabled = row.dataset.templateBaselineEnabled === 'true';
      const intent = templateIntents.get(row.dataset.templateUiId);
      const persisted = Boolean(row.dataset.templateId);
      const sortOrder = numeric(row.dataset.templateSortOrder, 0);
      return {
        uiId: row.dataset.templateUiId,
        id: stringId(row.dataset.templateId),
        version: stringId(row.dataset.templateVersion),
        sourceTemplateId: stringId(row.dataset.templateSourceId),
        templateKey: clean(row.dataset.templateKey),
        displayName: currentDisplayName,
        subject: currentSubject,
        body: currentBody,
        enabled: currentEnabled,
        sortOrder,
        sortOrderBaseline: numeric(row.dataset.templateBaselineSortOrder, 0),
        sortOrderChanged: !persisted || sortOrder !== numeric(row.dataset.templateBaselineSortOrder, 0),
        isCustom: row.dataset.templateKind === 'custom',
        overridden: lineage ? !intent?.reset && (row.dataset.templateHadOverride === 'true' || Object.values(intent?.fields || {}).includes('pin')) : !lineage,
        hadOverride: row.dataset.templateHadOverride === 'true',
        reset: lineage && Boolean(intent?.reset),
        fieldIntents: intent?.fields || {},
        subjectBaseline: baselineSubject,
        bodyBaseline: baselineBody,
        displayNameBaseline: baselineDisplayName,
        enabledBaseline: baselineEnabled,
        subjectChanged: Boolean(intent?.fields?.subject) || !persisted || currentSubject !== baselineSubject,
        bodyChanged: Boolean(intent?.fields?.body) || !persisted || currentBody !== baselineBody,
        displayNameChanged: Boolean(intent?.fields?.displayName) || !persisted || currentDisplayName !== baselineDisplayName,
        enabledChanged: Boolean(intent?.fields?.enabled) || !persisted || currentEnabled !== baselineEnabled
      };
    });
  }

  function readSnapshot() {
    return JSON.stringify({
      publication: { useSystem: inheritedGroup('publication'), intent: groupIntents.get('publication'), values: readPublication() },
      creators: { useSystem: inheritedGroup('creators'), intent: groupIntents.get('creators'), values: readSetRows(dom.creators, 'creator') },
      codes: { useSystem: inheritedGroup('codes'), intent: groupIntents.get('codes'),
        values: readSelectedCodes().sort((left, right) => Number(left) - Number(right)) },
      providers: { values: readProviders(), intents: [...providerIntents] },
      formats: { values: readFormats(), intents: [...formatIntents] },
      fields: readFields(),
      rules: readRules(),
      claims: readClaims(),
      templates: { values: readTemplates(), intents: [...templateIntents] }
    });
  }

  function draftDestinations() {
    if (disposed || !state.baseline) return [];
    const current = JSON.parse(readSnapshot()), baseline = JSON.parse(state.baseline);
    const definitions = [
      ['publication', 'patron', 'Publication options'], ['creators', 'workflow', 'Common creator list'],
      ['codes', 'workflow', 'Allowed patron codes'], ['providers', 'workflow', 'External search providers'],
      ['formats', 'patron', 'Material formats'], ['fields', 'patron', 'Custom fields'],
      ['rules', 'patron', 'Format rules'], ['claims', 'patron', 'Auto-claim rules'],
      ['templates', 'templates', 'Additional templates']
    ];
    return definitions.flatMap(([name, panel, label]) => {
      // Equal-display resets still own a draft, including built-in rule
      // columns sharing the MaterialFormatOverride row with Material formats.
      const ruleIntent = name === 'rules' && [...formatIntents.entries()].find(([, intent]) =>
        intent.reset || Object.keys(intent.fields).some(key => !['label', 'isEnabled', 'sortOrder'].includes(key)));
      if (JSON.stringify(current[name]) === JSON.stringify(baseline[name]) && !ruleIntent) return [];
      const values = Array.isArray(current[name]) ? current[name] : current[name]?.values;
      const original = Array.isArray(baseline[name]) ? baseline[name] : baseline[name]?.values;
      let index = Array.isArray(values) ? values.findIndex((value, index) => JSON.stringify(value) !== JSON.stringify(original?.[index])) : -1;
      const intents = current[name]?.intents;
      if (index < 0 && intents?.length) {
        const id = intents[0][0];
        index = values.findIndex(value => [value.id, value.code, value.uiId].includes(id));
      }
      if (index < 0 && ruleIntent) index = values.findIndex(value => value.code === ruleIntent[0]);
      const row = dom[name]?.querySelectorAll(':scope > [data-domain-row]')[Math.max(0, index)];
      return [{ key: name, panel, label, reveal() {
        if (!dom[name]?.isConnected || !root.contains(dom[name])) return null;
        // Use the existing disclosures; opening them changes presentation only.
        if (row || name === 'codes') openSettingEditor(row || dom.codes);
        const toggle = row?.querySelector('[data-rule-toggle], [data-template-toggle]');
        const codeEditor = !dom.codeSearch.disabled ? dom.codeSearch
          : !dom.codeRetry.hidden && !dom.codeRetry.disabled ? dom.codeRetry : dom.codesInheritField;
        return toggle || (name === 'codes' ? codeEditor : row?.querySelector('input, select, textarea')) ||
          addButtons[name] || dom[name].closest('.settings-fieldset');
      } }];
    });
  }

  function reorder(name, index, offset) {
    if (['fields', 'rules'].includes(name) && !canRedrawRules()) return;
    const rules = name === 'fields' ? readRules() : null;
    const values = readDomain(name);
    const next = index + offset;
    if (next < 0 || next >= values.length) return;
    if (name === 'publication') markGroup(name);
    const sortOrder = name === 'templates' ? movedTemplateSortOrder(values, index, offset) : null;
    if (name === 'templates' && !state.system && (!values[index].isCustom || sortOrder === null)) return;
    [values[index], values[next]] = [values[next], values[index]];
    if (name === 'templates') {
      if (sortOrder !== null) values[next].sortOrder = sortOrder;
      else orderSystemTemplateBlock(values, Math.min(index, next), Math.max(index, next));
      if (values.length === state.templateOrderBaseline.length &&
          values.every((value, position) => value.uiId === state.templateOrderBaseline[position])) {
        for (const value of values) value.sortOrder = value.sortOrderBaseline;
      }
    }
    if (name === 'formats' || name === 'providers') {
      values.forEach((value, order) => { value.sortOrder = (order + 1) * 10; });
      if (!state.system && name === 'formats') {
        for (const value of values) pinItem(formatIntents, value.code, 'sortOrder');
      }
    }
    const focusedAction = document.activeElement?.getAttribute('aria-label');
    const publicationAction = name === 'publication' ? document.activeElement?.dataset.rowAction : null;
    const formatAction = name === 'formats' ? document.activeElement?.dataset.rowAction : null;
    const providerAction = name === 'providers' ? document.activeElement?.dataset.rowAction : null;
    renderDomain(name, values);
    if (name === 'publication') focusPublicationRow(next, publicationAction);
    if (name === 'formats') {
      const row = dom.formats.querySelectorAll('[data-domain-row]')[next];
      (row?.querySelector(`[data-row-action="${formatAction}"]:not(:disabled)`) || row?.querySelector('[data-material-field="label"]'))?.focus();
    }
    if (providerAction) {
      const row = dom.providers.querySelectorAll('[data-domain-row]')[next];
      (row?.querySelector(`[data-row-action="${providerAction}"]:not(:disabled)`) || row?.querySelector('input'))?.focus();
    }
    if (name === 'fields') {
      renderRules(rules);
      focusFieldRow(next, focusedAction);
    }
    onChange();
  }

  function remove(name, index) {
    if (['fields', 'rules'].includes(name) && !canRedrawRules()) return;
    const values = readDomain(name);
    if (name === 'publication') markGroup(name);
    const rules = name === 'fields' ? readRules() : null;
    const removedFieldKey = name === 'fields' ? values[index]?.key : null;
    const [removed] = values.splice(index, 1);
    if (name === 'rules' && removed) {
      state.ruleRosterCodes = state.ruleRosterCodes.filter(code => code !== removed.code);
    }
    renderDomain(name, values);
    if (name === 'publication') focusPublicationRow(Math.min(index, values.length - 1));
    if (name === 'providers') {
      const row = dom.providers.querySelectorAll('[data-domain-row]')[Math.min(index, values.length - 1)];
      (row?.querySelector('input') || addButtons.providers)?.focus();
    }
    if (name === 'templates') {
      const rows = dom.templates.querySelectorAll('[data-domain-row]');
      (rows[Math.min(index, rows.length - 1)]?.querySelector('[data-template-toggle]') || addButtons.templates)?.focus();
    }
    if (name === 'fields') {
      for (const rule of rules || []) delete rule.customFields[removedFieldKey];
      state.models.rules = clone(rules);
      renderRules(rules);
      focusFieldRow(Math.min(index, values.length - 1));
    }
    onChange();
  }

  function readDomain(name) {
    return {
      publication: readPublication,
      creators: readCreatorRows,
      codes: readSelectedCodes,
      providers: readProviders,
      formats: readFormats,
      fields: readFields,
      rules: readRules,
      claims: () => readClaims(true),
      templates: readTemplates
    }[name]();
  }

  function focusFieldRow(index, actionName) {
    const row = dom.fields.querySelectorAll('[data-domain-row]')[index];
    const action = [...(row?.querySelectorAll('.settings-row-actions button') || [])]
      .find(button => !button.disabled && button.getAttribute('aria-label') === actionName);
    (action || row?.querySelector('input') || addButtons.fields)?.focus();
  }

  function focusPublicationRow(index, action) {
    const row = dom.publication.querySelectorAll('[data-domain-row]')[index];
    const target = action ? row?.querySelector(`[data-row-action="${action}"]:not(:disabled)`) : null;
    (target || row?.querySelector('[data-publication-field="label"]') || addButtons.publication)?.focus();
  }

  function renderDomain(name, values) {
    if (name === 'publication') renderPublication(values);
    else if (name === 'creators') renderSetRows(dom.creators, values, 'creator');
    else if (name === 'codes') renderCodes(values);
    else if (name === 'providers') renderProviders(values);
    else if (name === 'formats') renderFormats(values);
    else if (name === 'fields') renderFields(values);
    else if (name === 'rules') renderRules(values);
    else if (name === 'claims') renderClaims(values);
    else if (name === 'templates') renderTemplates(values);
  }

  function canRedrawRules(fieldKeys) {
    try {
      // Validate before reading/defaulting and rebuilding controls. A redraw
      // cannot turn an incomplete draft into an apparently valid replacement.
      validateRenderedRules(fieldKeys);
      return true;
    } catch (error) {
      state.validationError = error instanceof Error ? error.message : 'The format-rule editor is incomplete. Reload settings before saving.';
      return false;
    }
  }

  function validateRenderedRules(fieldKeys = new Set(readFields().map(item => item.key))) {
    const hasControl = (container, selector, tag, values) => {
      const controls = container.querySelectorAll(selector);
      return controls.length === 1 && controls[0].matches(tag) &&
        (!values || values.includes(controls[0].value));
    };
    const expectedCodes = new Set(state.ruleRosterCodes);
    const renderedCodes = new Set();
    for (const row of dom.rules.querySelectorAll('[data-domain-row]')) {
      const code = clean(row.dataset.ruleCode);
      if (!code || renderedCodes.has(code) ||
          !hasControl(row, '[data-rule-property="messageBehavior"]', 'select', MESSAGE_BEHAVIORS) ||
          !hasControl(row, '[data-rule-property="message"]', 'textarea')) {
        throw new Error('A format-rule editor is incomplete. Reload settings before saving.');
      }
      renderedCodes.add(code);
      for (const name of ['title', 'author', 'identifier', 'publication']) {
        if (!hasControl(row, `[data-format-field="${name}"]`, 'select', RULE_MODES) ||
            !hasControl(row, `[data-format-label="${name}"]`, 'input[type="text"]')) {
          throw new Error('A format-rule editor is missing a required control. Reload settings before saving.');
        }
      }
      const baselineRule = state.models.rules.find(item => item.code === code);
      const expectedKeys = new Set([
        ...fieldKeys,
        ...Object.keys(baselineRule?.customFields || {})
      ]);
      const actualKeys = new Set();
      for (const customRow of row.querySelectorAll('[data-custom-rule-key]')) {
        const key = customRow.dataset.customRuleKey;
        if (!key || actualKeys.has(key) ||
            !hasControl(customRow, '[data-custom-rule-property="mode"]', 'select', RULE_MODES) ||
            !hasControl(customRow, '[data-custom-rule-property="labelOverride"]', 'input[type="text"]')) {
          throw new Error('A custom field rule editor is incomplete. Reload settings before saving.');
        }
        actualKeys.add(key);
      }
      if ([...expectedKeys].some(key => !actualKeys.has(key))) {
        throw new Error('A custom field rule control is unavailable. Reload settings before saving.');
      }
    }
    if (renderedCodes.size !== expectedCodes.size ||
        [...expectedCodes].some(code => !renderedCodes.has(code))) {
      throw new Error('The format-rule editor is incomplete. Reload settings before saving.');
    }
  }

  function validateCurrentFields() {
    const requireControls = (row, selectors) => {
      if (selectors.some(selector => row.querySelectorAll(selector).length !== 1)) {
        throw new Error('The settings editor is incomplete. Reload settings before saving.');
      }
    };
    for (const row of dom.providers.querySelectorAll('[data-domain-row]')) {
      requireControls(row, ['input[type="text"]', 'input[type="url"]', 'input[type="checkbox"]']);
      if (!clean(row.dataset.providerKey)) throw new Error('The provider identity is unavailable. Reload settings before saving.');
    }
    for (const row of dom.publication.querySelectorAll('[data-domain-row]')) {
      requireControls(row, ['input[data-publication-field="label"]', 'input[type="checkbox"][data-publication-field="enabled"]']);
    }
    for (const row of dom.formats.querySelectorAll('[data-domain-row]')) {
      requireControls(row, ['input[data-material-field="label"]', 'input[type="checkbox"][data-material-field="enabled"]']);
      if (!clean(row.dataset.formatCode)) throw new Error('The material-format identity is unavailable. Reload settings before saving.');
    }
    for (const row of dom.fields.querySelectorAll('[data-domain-row]')) {
      requireControls(row, ['input[data-custom-field="label"]', 'select[data-custom-field="type"]',
        'input[data-custom-field="helpText"]', 'input[type="checkbox"][data-custom-field="enabled"]']);
      for (const option of row.querySelectorAll('[data-option-row]')) {
        requireControls(option, ['input[data-option-field="label"]', 'input[type="checkbox"][data-option-field="enabled"]']);
      }
    }
    for (const row of dom.creators.querySelectorAll('[data-domain-row]')) {
      const input = row.querySelector('input[data-domain-editable]');
      if (!input) throw new Error('The creator editor is incomplete. Reload settings before saving.');
      if (clean(input.value)) continue;
      const error = new Error('Remove or complete blank creator rows before saving.');
      error.validationControl = input;
      throw error;
    }
    if (readPublication().some(option => !option.id || !option.label)) {
      throw new Error('Publication options require stable IDs and labels. Delete a row to remove it.');
    }
    const reservedKeys = new Set(state.system ? BUILTIN_TEMPLATE_KEYS : []);
    for (const template of state.models.templates) {
      if (template.id && (state.system || template.isCustom)) reservedKeys.add(template.templateKey.toLowerCase());
    }
    const templateKey = row => clean(row.dataset.templateKey)?.toLowerCase();
    const draftKeys = new Set();
    for (const row of dom.templates.querySelectorAll('[data-domain-row]')) {
      requireControls(row, ['input.template-display-name', 'input.template-subject', 'textarea.template-body', 'input[type="checkbox"].template-enabled']);
      const identityError = keys => {
        const key = templateKey(row);
        if (!key) return 'The email-template identity is unavailable. Reload settings before saving.';
        if (!row.dataset.templateId && (reservedKeys.has(key) || keys.has(key))) {
          return 'The email-template identity is already used in this settings scope. Reload settings before saving.';
        }
      };
      const message = identityError(draftKeys);
      if (message) {
        onInvalidTemplate(row.querySelector('.template-display-name'), message, () => {
          const others = [...dom.templates.querySelectorAll('[data-template-id=""]')].filter(other => other !== row);
          return identityError(new Set(others.map(templateKey)));
        });
        throw new Error(message);
      }
      if (!row.dataset.templateId) draftKeys.add(templateKey(row));
    }
    const fields = readFields();
    const keys = new Set();
    for (const fieldValue of fields) {
      if (!fieldValue.key || !fieldValue.label ||
          !['text', 'textarea', 'select'].includes(fieldValue.type) || keys.has(fieldValue.key)) {
        throw new Error('Custom fields require unique stable keys, labels, and supported types.');
      }
      keys.add(fieldValue.key);
      const optionKeys = new Set();
      for (const option of fieldValue.options) {
        if (!option.id || !option.label || optionKeys.has(option.id)) {
          throw new Error('Custom-field options require unique stable IDs and labels.');
        }
        optionKeys.add(option.id);
      }
    }
  }

  function bindAdd(name, factory) {
    listen(addButtons[name], 'click', () => {
      if (name === 'creators' && creatorsOptionsHidden()) return;
      if (['fields', 'rules'].includes(name) && !canRedrawRules()) return;
      const rules = name === 'fields' ? readRules() : null;
      const values = readDomain(name);
      if (name === 'rules' && eligibleRuleFormats(values).length === 0) {
        updateRuleAvailability();
        return;
      }
      const added = factory(values);
      if (!added) return;
      if (['creators', 'publication'].includes(name)) markGroup(name);
      values.push(added);
      if (name === 'rules' && !state.ruleRosterCodes.includes(added.code)) {
        state.ruleRosterCodes = [...state.ruleRosterCodes, added.code];
      }
      if (name === 'rules') expandedRuleCodes.add(added.code);
      renderDomain(name, values);
      if (name === 'creators') focusSetRow(values.length - 1);
      if (name === 'publication') focusPublicationRow(values.length - 1);
      if (name === 'formats') dom.formats.lastElementChild?.querySelector('[data-material-field="label"]')?.focus();
      if (name === 'templates') {
        const row = dom.templates.lastElementChild;
        row?.querySelector('[data-template-toggle]')?.click();
        row?.querySelector('.template-display-name')?.focus();
      }
      if (name === 'rules') dom.rules.lastElementChild?.querySelector('[data-rule-toggle]')?.focus();
      if (name === 'fields') {
        renderRules(rules);
        focusFieldRow(values.length - 1);
      }
      onChange();
    });
  }

  listen(dom.rules, 'change', event => {
    const row = event.target.closest('[data-rule-code]');
    if (row && event.target.matches('[data-format-field], [data-custom-rule-property="mode"]')) updateRuleSummary(row);
  });
  bindAdd('publication', values => ({
    id: draftKey('option_', [...state.models.publication, ...values].map(item => item.id)),
    label: 'New option', enabled: true, sortOrder: (values.length + 1) * 10
  }));
  bindAdd('creators', () => ({ value: 'New creator' }));
  listen(dom.codeSearch, 'input', renderCodeOptions);
  listen(dom.codeSearch, 'click', renderCodeOptions);
  listen(dom.codeSearch, 'focus', event => {
    if (event.relatedTarget !== dom.codeOptions) positionCodePicker(true);
  });
  listen(dom.scroller, 'scroll', () => positionCodePicker());
  listen(window, 'scroll', () => positionCodePicker());
  listen(window, 'resize', () => positionCodePicker());
  listen(window.visualViewport, 'resize', () => positionCodePicker());
  listen(window.visualViewport, 'scroll', () => positionCodePicker());
  const codeLayoutObserver = window.ResizeObserver ? new window.ResizeObserver(() => {
    if (!dom.codeOptions.hidden) positionCodePicker();
  }) : null;
  codeLayoutObserver?.observe(dom.scroller);
  codeLayoutObserver?.observe(dom.codeSearch);
  events.signal.addEventListener('abort', () => codeLayoutObserver?.disconnect(), { once: true });
  listen(dom.codeOptions, 'scroll', activeCodeOption);
  listen(dom.codeSearch, 'keydown', event => {
    if (event.key === 'Escape') {
      if (!dom.codeOptions.hidden) event.stopPropagation();
      closeCodePicker();
    } else if (event.key === 'Tab') {
      closeCodePicker();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (dom.codeSearch.disabled) return;
      event.preventDefault();
      if (dom.codeOptions.hidden) renderCodeOptions();
      activeCodeOption();
      const total = dom.codeOptions.querySelectorAll('[role="option"]').length;
      highlightCode(event.key === 'ArrowDown' ? state.codeHighlight + 1
        : state.codeHighlight <= 0 ? total - 1 : state.codeHighlight - 1);
    } else if (event.key === 'Enter') {
      // Enter in a picker must never submit the Settings form or arbitrary typed text.
      event.preventDefault();
      positionCodePicker();
      activeCodeOption()?.click();
    }
  });
  const codePicker = dom.codeSearch.parentElement;
  listen(codePicker, 'focusout', event => {
    if (!codePicker.contains(event.relatedTarget)) closeCodePicker();
  });
  listen(dom.codeOptions, 'pointerup', event => {
    if (event.button !== 0) return;
    if (document.activeElement === dom.codeOptions) {
      dom.codeSearch.focus({ preventScroll: true });
    }
    positionCodePicker();
  });
  listen(dom.codeRetry, 'click', async () => {
    if (state.codeLookupPending) return;
    const owner = state.data;
    const restoreFocus = document.activeElement === dom.codeRetry;
    state.codeLookupPending = true;
    renderCodes(readSelectedCodes());
    try { await onRetryCodes(); }
    finally {
      if (!disposed && state.data === owner) {
        state.codeLookupPending = false;
        renderCodes(readSelectedCodes());
        if (restoreFocus && dom.codeRetry.hidden &&
            [dom.codeRetry, document.body].includes(document.activeElement)) {
          dom.codeSearch.focus();
        }
      }
    }
  });
  listen(dom.codeEligibilityEnabled, 'change', updateCodeWarning);
  listen(dom.codes, 'change', updateCodeWarning);
  bindAdd('providers', values => {
    // A removed draft row still owns its persisted identity until save/reload.
    const accepted = array(property(systemConfig(state.data), 'providers'));
    const keys = new Set([...accepted, ...values].map(value => String(value.key || '').toLowerCase()));
    let index = 1;
    while (keys.has(`provider_${index}`)) index += 1;
    return { id: null, key: `provider_${index}`, label: 'New provider', urlTemplate: '', isEnabled: false, overridden: true };
  });
  bindAdd('formats', values => {
    const codes = [...state.models.formats, ...values].map(value => value.code).concat(state.ruleRosterCodes);
    return { id: null, code: draftKey('custom_', codes), ownerOrganizationId: currentOrganizationId(), label: 'New format', isEnabled: true, overridden: true };
  });
  bindAdd('fields', values => {
    const keys = [...state.models.fields, ...values].map(value => value.key);
    for (const rule of state.models.rules) {
      keys.push(...Object.keys(rule.customFields));
    }
    return { id: null, key: draftKey('field_', keys), type: 'text', label: 'New field', enabled: true, options: [] };
  });
  bindAdd('rules', values => {
    const format = eligibleRuleFormats(values)[0];
    if (!format) return null;
    return normalizeRule({ code: format.code }, format);
  });
  bindAdd('claims', values => ({ materialFormatId: readFormats()[0]?.id || '', staffUserId: '' }));
  function unusedTemplateKey(values) {
    // The DACPAC uses a case-insensitive collation for unique template keys.
    const keys = [...values, ...state.models.templates].map(value => value.templateKey);
    const prefix = state.system ? 'rejection:template_' : 'rejection:custom_template_';
    return draftKey(prefix, keys);
  }

  bindAdd('templates', values => ({
    id: null,
    templateKey: unusedTemplateKey(values),
    displayName: 'New rejection template',
    subject: '',
    body: '',
    sortOrder: Math.min(2147483647, Math.max(0, ...values.map(value => value.sortOrder ?? 0)) + 10),
    enabled: true,
    isCustom: !state.system
  }));

  function populate(data, system) {
    if (disposed) return;
    state.data = data || {};
    state.system = Boolean(system);
    groupIntents.clear(); groupOwned.clear(); providerIntents.clear(); formatIntents.clear(); templateIntents.clear();
    reservedDraftKeys.clear();
    expandedRuleCodes.clear();
    state.codeLookupPending = false;
    state.validationError = null;
    try {
      validateEditorSnapshot(state.data, state.system);
    } catch (error) {
      state.validationError = error instanceof Error ? error.message : 'The settings snapshot cannot be safely edited.';
    }
    dom.codeSearch.value = '';
    const configured = systemConfig(data);
    const library = libraryConfig(data);
    const publication = useSet('publicationOptions', state.system).map(normalizeOption);
    const creators = useSet('commonCreators', state.system).map(item => clean(typeof item === 'string' ? item : property(item, 'value'))).filter(Boolean);
    const codes = setValues('codes', state.system);
    const providerValues = state.system
      ? array(property(configured, 'providers'))
      : array(effective(data, 'externalSearchProviders')).map(item => ({ ...item, id: stringId(property(item, 'id')), overridden: bool(property(item, 'overridden')) }));
    const formats = normalizeFormats(state.system ? property(configured, 'formats') : effective(data, 'formats'));
    const effectiveFormats = normalizeFormats(effective(data, 'formats'));
    const fields = normalizeCustomFields(property(property(data, 'stored'), 'customFields'));
    const storedFormatRules = array(property(property(data, 'stored'), 'formatRules'));
    const storedRulesByCode = new Map(storedFormatRules.map(item => [
      clean(property(item, 'code')),
      property(item, 'customFields') || {}
    ]).filter(([code]) => code));
    const rules = effectiveFormats.map(format => {
      return normalizeRule({
        code: format.code,
        messageBehavior: format.messageBehavior,
        message: format.message,
        customFields: storedRulesByCode.get(format.code) || {},
        ...format.fields
      }, format);
    });
    const claims = state.system ? [] : array(property(property(data, 'stored'), 'autoClaimRules')).filter(item => property(item, 'active') !== false);
    const templates = templateEditorValues(data);
    state.originalTemplates = clone(templates.filter(item => item.isCustom));
    state.deletedFormats = [];
    state.models = { publication, creators, codes, providers: providerValues, formats, fields, rules, claims, templates,
      savedCustomFieldRules: storedRulesByCode };
    state.ruleRosterCodes = rules.map(item => item.code);

    if (addButtons.providers) addButtons.providers.hidden = !state.system;
    if (addButtons.formats) addButtons.formats.hidden = state.system;
    if (addButtons.fields) addButtons.fields.hidden = state.system;
    if (addButtons.claims) addButtons.claims.hidden = state.system;
    if (addButtons.templates) addButtons.templates.hidden = false;

    const libraryPublication = property(library, 'publicationOptions');
    const libraryCreators = property(library, 'commonCreators');
    const libraryCodes = property(library, 'allowedPatronCodeIds');
    groupOwned.set('publication', Boolean(libraryPublication?.exists));
    groupOwned.set('creators', Boolean(libraryCreators?.exists));
    groupOwned.set('codes', Boolean(libraryCodes?.exists));
    renderPublication(publication);
    renderSetRows(dom.creators, creators.map(value => ({ value, savedValue: value })), 'creator');
    renderCodes(codes);
    renderProviders(providerValues);
    renderFormats(formats);
    renderFields(fields);
    renderRules(rules);
    renderClaims(claims);
    dom.templates?.replaceChildren();
    renderTemplates(templates);
    state.templateOrderBaseline = [...dom.templates.querySelectorAll('[data-domain-row]')].map(row => row.dataset.templateUiId);
    state.baseline = readSnapshot();
  }

  function collect() {
    if (!state.data || !state.baseline) {
      throw new Error('Settings are still loading. Reload settings before saving.');
    }
    if ([
      dom.publication,
      dom.creators,
      dom.codes,
      dom.codeSelection,
      dom.codeSearch,
      dom.providers,
      dom.formats,
      dom.fields,
      dom.rules,
      dom.claims,
      dom.templates
    ].some(container => !container)) {
      throw new Error('The settings editor is incomplete. Reload settings before saving.');
    }
    if (state.validationError) throw new Error(state.validationError);
    validateCurrentFields();
    validateRenderedRules();

    const values = {
      publication: readPublication(),
      creators: readSetRows(dom.creators, 'creator'),
      codes: readSelectedCodes(),
      providers: readProviders(),
      formats: readFormats(),
      fields: readFields(),
      rules: readRules(),
      claims: readClaims(),
      templates: readTemplates()
    };
    if (values.claims.some(item => !item.materialFormatId || !item.staffUserId)) {
      throw new Error('Each auto-claim rule needs a format and an eligible staff user.');
    }
    const normalizedCodes = values.codes.map(normalizePatronCodeId);
    if (normalizedCodes.some(value => value === null) || new Set(normalizedCodes).size !== normalizedCodes.length) {
      throw new Error('Patron-code IDs must be unique positive Polaris integers.');
    }
    const deletedFormats = state.deletedFormats.map(item => ({ ...item }));
    const current = JSON.parse(readSnapshot());
    const baseline = state.baseline ? JSON.parse(state.baseline) : {};
    const domainsChanged = {};
    for (const name of ['publication', 'creators', 'codes', 'providers', 'formats', 'fields', 'rules', 'claims', 'templates']) {
      domainsChanged[name] = JSON.stringify(current[name]) !== JSON.stringify(baseline[name]);
    }
    if ([...formatIntents.values()].some(intent => Object.keys(intent.fields).some(key => !['label', 'isEnabled', 'sortOrder'].includes(key)))) {
      domainsChanged.rules = true;
    }
    const sparse = (value, intent, identity) => {
      if (intent.reset) return { ...identity, reset: true };
      const result = { ...identity, pinOverrides: true };
      for (const [key, action] of Object.entries(intent.fields)) {
        const [group, propertyName] = key.split('.');
        const currentValue = propertyName ? value[group]?.[propertyName] : value[group];
        let desired = action === 'reset' ? null : currentValue;
        if (action === 'pin' && propertyName === 'label') {
          const accepted = baseline.rules.find(rule => rule.code === value.code);
          if (currentValue === accepted?.[group].label) {
            // Preserve explicit pin intent, including a return to the single-line display.
            desired = property(rawFormat(value.code), group + 'Label') ?? systemFormat(value.code).fields[group].label;
          }
        }
        if (propertyName) { result[group] ||= {}; result[group][propertyName] = desired; }
        else result[group] = desired;
      }
      return result;
    };
    const writes = {
      providers: state.system ? values.providers.map(value => {
        const original = baseline.providers?.values.find(item => item.id === value.id);
        const result = { id: value.id, key: value.key };
        for (const key of ['label', 'urlTemplate', 'isEnabled', 'sortOrder']) {
          if (!original || original[key] !== value[key]) result[key] = value[key];
        }
        return result;
      }) : values.providers.filter(value => providerIntents.has(value.id))
        .map(value => sparse(value, providerIntents.get(value.id), { id: value.id, key: value.key })),
      formats: state.system ? values.formats.map(value => {
        const original = baseline.formats?.values.find(item => item.id === value.id);
        const result = { id: value.id, code: value.code, version: value.version };
        for (const key of ['label', 'isEnabled', 'sortOrder']) if (!original || original[key] !== value[key]) result[key] = value[key];
        return result;
      }) : values.formats.flatMap(value => {
        if (value.ownerOrganizationId === currentOrganizationId()) {
          const original = baseline.formats?.values.find(item => item.id && item.id === value.id);
          if (!original) return [value];
          const result = { id: value.id, code: value.code, version: value.version, ownerOrganizationId: value.ownerOrganizationId };
          for (const key of ['label', 'isEnabled', 'sortOrder']) if (original[key] !== value[key]) result[key] = value[key];
          return [result];
        }
        const intent = formatIntents.get(value.code);
        if (!intent) return [];
        const fields = Object.fromEntries(Object.entries(intent.fields).filter(([key]) => ['label', 'isEnabled', 'sortOrder'].includes(key)));
        return intent.reset || Object.keys(fields).length ? [sparse(value, { ...intent, fields },
          { id: value.id, code: value.code, version: value.version })] : [];
      }),
      rules: values.rules.map(value => {
        const format = values.formats.find(item => item.code === value.code);
        if (state.system || format?.ownerOrganizationId === currentOrganizationId()) {
          const original = baseline.rules?.find(item => item.code === value.code);
          const result = { code: value.code };
          for (const key of ['messageBehavior', 'message']) {
            if (original?.[key] !== value[key]) result[key] = value[key];
          }
          for (const key of ['title', 'author', 'identifier', 'publication']) {
            for (const member of ['mode', 'label']) {
              if (original?.[key]?.[member] === value[key][member]) continue;
              result[key] ||= {};
              result[key][member] = value[key][member];
            }
          }
          if (!state.system) result.customFields = value.customFields;
          return result;
        }
        const intent = formatIntents.get(value.code);
        const fields = Object.fromEntries(Object.entries(intent?.fields || {}).filter(([key]) => !['label', 'isEnabled', 'sortOrder'].includes(key)));
        return { ...sparse(value, { reset: false, fields }, { code: value.code }), customFields: value.customFields };
      })
    };
    const changed = Object.values(domainsChanged).some(Boolean);
    const collectedValues = {
      ...values,
      rules: state.system
        ? values.rules.map(rule => {
            const serialized = { ...rule };
            delete serialized.customFields;
            return serialized;
          })
        : values.rules,
      publicationUseSystem: Boolean(current.publication?.useSystem),
      creatorsUseSystem: Boolean(current.creators?.useSystem),
      codesUseSystem: Boolean(current.codes?.useSystem)
    };
    if (!changed) return {
      changed: deletedFormats.length > 0,
      domainsChanged,
      writes,
      values: collectedValues,
      templates: [],
      deletedFormats
    };
    const deletedTemplates = state.originalTemplates
      .filter(original => !values.templates.some(current => current.id && current.id === stringId(property(original, 'id'))))
      .map(original => ({ templateKey: property(original, 'templateKey'), isCustom: true, reset: true }));
    return {
      changed: true,
      domainsChanged,
      writes,
      values: collectedValues,
      templates: domainsChanged.templates ? values.templates.concat(deletedTemplates) : [],
      deletedFormats
    };
  }

  return {
    dispose() { if (disposed) return; disposed = true; events.abort(); },
    captureSavedRowFocus,
    templateValue,
    populate,
    collect,
    setBaseline: () => { state.baseline = readSnapshot(); },
    snapshot: () => readSnapshot(),
    draftDestinations,
    codeOwnership: () => ({ customized: groupOwned.get('codes'), pending: groupIntents.has('codes') }),
    closeCodePicker,
    setCodeChoices(choices) {
      if (disposed) return;
      if (!Array.isArray(choices) || choices.some(choice => !isRecord(choice) ||
          !normalizePatronCodeId(property(choice, 'id')) || typeof property(choice, 'description') !== 'string')) {
        throw new Error('Patron-code lookup returned invalid choices. Retry the lookup.');
      }
      state.data.patronCodeChoices = choices;
      state.data.patronCodeChoicesUnavailable = false;
      renderCodes(readSelectedCodes());
    },
    refreshCodeWarning: updateCodeWarning
  };
}
