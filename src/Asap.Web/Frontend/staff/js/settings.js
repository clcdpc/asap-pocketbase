import { authorizedJson, HttpError, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { createDraftScope } from './draft-scope.js';
import { createSettingsDomainEditors, isPickerOptionVisible, positionSettingsPicker, scrollPickerOption, validateEditorSnapshot } from './settings-domains.js';
import { actorKey } from './session-identity.js';
import { unconfirmedResponseError } from './mutation-outcome.js';
import { createEmailTemplatePlaceholders, templateLabelSuffixes } from './email-template-placeholders.js';
import { createPatronTextPlaceholders } from './patron-text-placeholders.js';
import { insertPlaceholderText } from './placeholder-editing.js';
import { createEmailTestController } from './email-test.js';
import { confirmAction, controlSnapshot } from './confirmation.js';
import { byDisplayLabel } from './display-order.js';
import { focusInheritancePreview, inheritanceStatus, openSettingEditor } from './settings-inheritance.js';
import { clean, object, property, meaningful, hasTemplateText } from './settings-values.js';
import { isLibraryOrganization, validateOrganizationCatalog } from './settings-organization-catalog.js';

const WORKFLOW_FIELDS = [
  ['suggestionLimit', 'suggestion-limit', 'number'],
  ['suggestionLimitMessage', 'suggestion-limit-message', 'text'],
  ['outstandingTimeoutEnabled', 'outstanding-timeout-enabled', 'boolean'],
  ['outstandingTimeoutDays', 'outstanding-timeout-days', 'number'],
  ['outstandingTimeoutSendEmail', 'outstanding-timeout-send-email', 'boolean'],
  ['outstandingTimeoutRejectionTemplateId', 'outstanding-timeout-rejection-template-id', 'id'],
  ['holdPickupTimeoutEnabled', 'hold-pickup-timeout-enabled', 'boolean'],
  ['holdPickupTimeoutDays', 'hold-pickup-timeout-days', 'number'],
  ['pendingHoldTimeoutEnabled', 'pending-hold-timeout-enabled', 'boolean'],
  ['pendingHoldTimeoutDays', 'pending-hold-timeout-days', 'number'],
  ['additionalCopyTimeoutEnabled', 'additional-copy-timeout-enabled', 'boolean'],
  ['additionalCopyTimeoutDays', 'additional-copy-timeout-days', 'number'],
  ['autoPromote', 'auto-promote', 'boolean'],
  ['commonAuthorsEnabled', 'common-authors-enabled', 'boolean'],
  ['commonAuthorsLabel', 'common-authors-label', 'text'],
  ['commonAuthorsHelp', 'common-authors-help', 'text'],
  ['commonAuthorsMessage', 'common-authors-message', 'text'],
  ['allowPatronAutoholdOptOut', 'allow-patron-autohold-opt-out', 'boolean'],
  ['allowAnyRegisteredCardLogin', 'allow-any-registered-card-login', 'boolean'],
  ['patronCodeEligibilityEnabled', 'patron-code-eligibility-enabled', 'boolean'],
  ['patronCodeEligibilityMessage', 'patron-code-eligibility-message', 'text']
];

const PATRON_FIELDS = [
  ['pageTitle', 'patron-page-title'],
  ['barcodeLabel', 'patron-barcode-label'],
  ['pinLabel', 'patron-pin-label'],
  ['loginPrompt', 'patron-login-prompt', 'message'],
  ['loginNote', 'patron-login-note', 'message'],
  ['suggestionFormNote', 'patron-suggestion-form-note', 'message'],
  ['noEmailMessage', 'patron-no-email-message', 'message'],
  ['successTitle', 'patron-success-title'],
  ['successMessage', 'patron-success-message', 'message'],
  ['alreadySubmittedMessage', 'patron-already-submitted-message', 'message'],
  ['ebookMessage', 'patron-ebook-message', 'message'],
  ['eaudiobookMessage', 'patron-eaudiobook-message', 'message'],
  ['suggestionStatusLabel', 'patron-suggestion-status-label'],
  ['outstandingPurchaseStatusLabel', 'patron-outstanding-purchase-status-label'],
  ['pendingHoldStatusLabel', 'patron-pending-hold-status-label'],
  ['holdPlacedStatusLabel', 'patron-hold-placed-status-label'],
  ['closedStatusLabel', 'patron-closed-status-label'],
  ['rejectedStatusLabel', 'patron-rejected-status-label'],
  ['holdCompletedStatusLabel', 'patron-hold-completed-status-label'],
  ['holdNotPickedUpStatusLabel', 'patron-hold-not-picked-up-status-label'],
  ['manualStatusLabel', 'patron-manual-status-label'],
  ['silentStatusLabel', 'patron-silent-status-label']
];

const EMAIL_FIELDS = [
  ['fromAddress', 'email-from-address'],
  ['fromName', 'email-from-name']
];

const SYSTEM_FIELDS = [
  ['staffUrl', 'system-staff-url'],
  ['leapBibUrlPattern', 'leap-bib-url-pattern'],
  ['leapPatronUrlPattern', 'leap-patron-url-pattern'],
  ['systemNotEnabledMessage', 'ui-system-not-enabled-msg'],
  ['misconfiguredMessage', 'ui-misconfigured-msg']
];

const POLARIS_FIELDS = [
  ['host', 'polaris-host'],
  ['accessId', 'polaris-access-id'],
  ['staffDomain', 'polaris-domain'],
  ['adminUser', 'polaris-admin-user'],
  ['workstationId', 'polaris-workstation-id'],
  ['systemPolarisUserId', 'polaris-system-user-id']
];

const SETTINGS_OPERATION_SLOTS = ['administration-settings', 'administration-staff-access', 'administration-polaris-test', 'administration-scope', 'administration-patron-codes'];
const LOGO_RESET_KEY = 'branding.logo';

const TEMPLATE_FIELDS = [
  ['suggestion_submitted', 'submit', 'email-submit-subject', 'email-submit-body'],
  ['purchase_approved', 'purchase-approved', 'email-purchase-approved-subject', 'email-purchase-approved-body'],
  ['already_owned_pending', 'owned-pending', 'email-owned-pending-subject', 'email-owned-pending-body'],
  ['already_owned_closed', 'owned-closed', 'email-owned-closed-subject', 'email-owned-closed-body'],
  ['hold_placed', 'hold', 'email-hold-subject', 'email-hold-body'],
  ['rejected', 'rejected', 'email-rejected-subject', 'email-rejected-body'],
  ['staff_title_assignment', 'staff-title-assignment', 'email-staff-title-assignment-subject', 'email-staff-title-assignment-body'],
  ['staff_new_patron_request', 'staff-new-patron-request', 'email-staff-new-patron-request-subject', 'email-staff-new-patron-request-body'],
  ['staff_automatic_assignment', 'staff-automatic-assignment', 'email-staff-automatic-assignment-subject', 'email-staff-automatic-assignment-body'],
  ['staff_purchase_reminder', 'staff-purchase-reminder', 'email-staff-purchase-reminder-subject', 'email-staff-purchase-reminder-body'],
  ['staff_additional_copy_reminder', 'staff-additional-copy-reminder', 'email-staff-additional-copy-reminder-subject', 'email-staff-additional-copy-reminder-body'],
  ['staff_additional_copy_assignment', 'staff-additional-copy-assignment', 'email-staff-additional-copy-assignment-subject', 'email-staff-additional-copy-assignment-body'],
  ['staff_weekly_summary', 'staff-weekly-summary', 'email-staff-weekly-summary-subject', 'email-staff-weekly-summary-body']
];

function node(tag, attributes = {}, children = []) {
  const value = document.createElement(tag);
  for (const [name, attribute] of Object.entries(attributes)) {
    if (attribute === null || attribute === undefined) continue;
    if (name === 'className') value.className = attribute;
    else if (name === 'text') value.textContent = attribute;
    else if (name === 'checked') value.checked = Boolean(attribute);
    else if (name === 'disabled') value.disabled = Boolean(attribute);
    else if (name === 'value') value.value = attribute;
    else {
      value.setAttribute(name, String(attribute));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    value.append(child instanceof globalThis.Node ? child : document.createTextNode(String(child)));
  }
  return value;
}

function isNonemptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonnegativeInt32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

function isCanonicalPositiveInt64Id(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) &&
    (value.length < 19 || value.length === 19 && value <= '9223372036854775807');
}

function stringValue(value) {
  return value === null || value === undefined ? '' : String(value);
}

function mergeConfigured(system, override, fallback = {}) {
  const result = { ...object(fallback) };
  for (const [key, value] of Object.entries(object(system))) {
    if (key !== 'version' && meaningful(value)) result[key] = value;
  }
  for (const [key, value] of Object.entries(object(override))) {
    if (key !== 'version' && meaningful(value)) result[key] = value;
  }
  return result;
}

function readControl(control, kind = 'text') {
  if (!control) return null;
  if (kind === 'message') return control.value.trim() ? control.value : null;
  if (kind === 'boolean' || control.type === 'checkbox') return control.checked;
  if (kind === 'id') {
    return clean(control.value);
  }
  if (kind === 'number' || control.type === 'number') {
    const value = control.value.trim();
    return value === '' ? null : Number(value);
  }
  return clean(control.value);
}

function writeControl(control, value) {
  if (!control) return;
  if (control.type === 'checkbox') {
    control.checked = Boolean(value);
  } else {
    control.value = value === null || value === undefined ? '' : String(value);
  }
}

function controlValue(control) {
  if (control.type === 'checkbox') return control.checked;
  return control.value;
}

function snapshotForm(form) {
  return [...form.elements].filter(control => control.matches('input, textarea, select') && !control.closest?.('[data-settings-ignore="true"]'))
    .map(control => [control.id, controlValue(control)]);
}

function sameSnapshot(first, second) {
  return JSON.stringify(first) === JSON.stringify(second);
}

function snapshotValues(rows) {
  return Array.isArray(rows) ? rows : [];
}

function snapshotSet(snapshot) {
  return snapshot && snapshot.exists ? snapshotValues(snapshot.values) : [];
}

function templateRows(data) {
  return Array.isArray(data?.stored?.templates) ? data.stored.templates : [];
}

function templateEffectiveRows(data, organizationId) {
  const rows = templateRows(data);
  const system = rows.filter(row => Number(row.organizationId) === 1);
  if (organizationId === 1) return system;
  const library = rows.filter(row => Number(row.organizationId) === organizationId);
  return system.map(row => {
    const override = library.find(item => String(item.sourceTemplateId || '') === String(row.id));
    const staffTemplate = String(row.templateKey || '').startsWith('staff_');
    return {
      ...row,
      organizationId,
      displayName: hasTemplateText(override?.displayName) ? override.displayName : row.displayName,
      overrideId: override?.id,
      subject: staffTemplate
        ? override?.subject !== null && override?.subject !== undefined ? override.subject : row.subject
        : hasTemplateText(override?.subject) ? override.subject : row.subject,
      body: staffTemplate
        ? override?.body !== null && override?.body !== undefined ? override.body : row.body
        : hasTemplateText(override?.body) ? override.body : row.body,
      enabled: override?.enabled === false ? false : row.enabled,
      sourceTemplateId: override ? String(row.id) : null,
      overridden: Boolean(override)
    };
  }).concat(library.filter(row => row.isCustom));
}

export function bindSettingsScrolling(root, signal) {
  if (!window.ResizeObserver) return;
  const sidebar = root.querySelector('.settings-sidebar');
  const footer = root.querySelector('.settings-save-bar');
  const scroller = root.querySelector('#settings-scroll');
  let previousHeight = 0;
  const syncScrolling = () => {
    if (!root.getClientRects().length) {
      previousHeight = 0;
      return;
    }
    // Keep enough room to edit a multiline field. In short windows the same
    // form and footer flow into the document and remain reachable by scrolling.
    const stickyNavigation = window.getComputedStyle(sidebar).position === 'sticky' ? sidebar.offsetHeight + 28 : 0;
    const height = root.clientHeight - footer.offsetHeight;
    const lostHeight = previousHeight - height;
    previousHeight = height;
    const bounded = height >= Math.max(160, stickyNavigation);
    const focus = root.ownerDocument.activeElement;
    const footerHasFocus = footer.contains(focus) && !focus.matches(':active');
    if (bounded !== root.classList.contains('bounded')) {
      root.classList.toggle('bounded', bounded);
    } else if (!footerHasFocus) {
      if (!bounded || lostHeight <= 0 || !scroller.contains(focus) || focus.matches(':active') ||
          focus.closest(':popover-open, dialog:modal')) return;
      const pane = scroller.getBoundingClientRect();
      const field = focus.getBoundingClientRect();
      const style = window.getComputedStyle(focus);
      const outline = focus.matches(':focus-visible') ? Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)) : 0;
      const bottom = field.bottom + outline;
      // Leave focus alone if it was already outside the pane before the resize.
      if (field.top - outline < pane.top || bottom <= pane.bottom || bottom > pane.bottom + lostHeight) return;
    }
    if (footerHasFocus) footer.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (root.contains(focus)) focus.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const observer = new window.ResizeObserver(syncScrolling);
  observer.observe(root);
  observer.observe(sidebar);
  observer.observe(footer, { box: 'border-box' });
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  return syncScrolling;
}

export function createSettingsController({
  root,
  tab,
  announce,
  onPanelChange,
  onScopeChange,
  prepareDeparture,
  onCommitted = () => {},
  onConfigurationCommitted = () => {},
  onStaffAccessCommitted = () => {},
  onOrganizationCatalogCommitted = () => {},
  refreshCurrentStaff = async () => true,
  onRefreshed = () => {},
  onUnconfirmed = () => {},
  onInterrupted = () => {},
  onEmailTestOperations = () => {}, onEmailTestSubmitted = () => {}, onStaffAuditHistory = () => {}
}) {
  const dom = {
    message: root.querySelector('#settings-message'),
    draftBlockers: root.querySelector('#settings-draft-blockers'),
    commonAuthorsEnabled: root.querySelector('#common-authors-enabled'),
    commonAuthorsOptions: root.querySelector('#common-authors-options'),
    promotionToms: root.querySelector('#excluded-promotion-toms'),
    promotionTomOptions: root.querySelector('#promotion-tom-options'),
    promotionTomSearch: root.querySelector('#promotion-toms-search'),
    promotionTomCount: root.querySelector('#promotion-toms-count'),
    promotionTomEmpty: root.querySelector('#promotion-toms-no-matches'),
    promotionTomSelection: root.querySelector('#promotion-toms-selection'),
    promotionTomChips: root.querySelector('#promotion-toms-chips'),
    patronCodeConfiguration: root.querySelector('#patron-code-configuration'),
    patronCodeCount: root.querySelector('#patron-code-configuration-count'),
    patronCodeState: root.querySelector('#patron-code-configuration-state'),
    patronCodeEnabled: root.querySelector('#patron-code-eligibility-enabled'),
    patronCodeMessage: root.querySelector('#patron-code-eligibility-message'),
    patronCodeSelection: root.querySelector('#patron-code-selection'),
    outstandingTimeoutEmail: root.querySelector('#outstanding-timeout-email'),
    scopeField: root.querySelector('#settings-scope-field'),
    scope: root.querySelector('#settings-scope'),
    libraryScope: root.querySelector('#settings-library-scope'),
    systemStaffUrl: root.querySelector('#system-staff-url'),
    useCurrentStaffUrl: root.querySelector('#use-current-staff-url'),
    staffUrlCandidate: root.querySelector('#system-staff-url-candidate'),
    postmarkToken: root.querySelector('#email-postmark-token'),
    clearPostmarkToken: root.querySelector('#email-clear-postmark-token'),
    postmarkTokenStatus: root.querySelector('#email-token-status'),
    senderAddress: root.querySelector('#email-from-address'),
    senderName: root.querySelector('#email-from-name'),
    senderSummary: root.querySelector('#email-template-sender'),
    form: root.querySelector('#settings-form'),
    scroller: root.querySelector('#settings-scroll'),
    version: root.querySelector('#settings-version'),
    nav: [...root.querySelectorAll('#settings-nav [data-settings-panel]')],
    panels: [...root.querySelectorAll('[data-settings-panel-content]')],
    refresh: root.querySelector('#settings-refresh'),
    cancelLoading: root.querySelector('#settings-cancel-loading'),
    roster: root.querySelector('.settings-staff-roster'),
    saveBar: root.querySelector('.settings-save-bar'),
    saveActions: root.querySelector('.settings-save-bar .form-actions'),
    save: root.querySelector('#settings-save'),
    discard: root.querySelector('#settings-discard'),
    resetTrigger: root.querySelector('#settings-reset-trigger'),
    resetActions: root.querySelector('#settings-reset-actions'),
    closeResetActions: root.querySelector('#settings-reset-actions [data-dialog-close]'),
    reset: root.querySelector('#settings-reset'),
    resetIndividual: root.querySelector('#settings-reset-individual'),
    resetChooser: root.querySelector('#settings-reset-chooser'),
    resetChoices: root.querySelector('[data-reset-choices]'),
    closeResetChooser: root.querySelector('#settings-reset-chooser [data-dialog-close]'),
    testPolaris: root.querySelector('#btn-test-polaris'),
    syncOrganizations: root.querySelector('#btn-sync-organizations'),
    polarisResult: root.querySelector('#polaris-test-result'),
    syncResult: root.querySelector('#organizations-sync-result'),
    polarisAnnouncement: root.querySelector('#polaris-action-announcement'),
    organizationStatus: root.querySelector('#organizations-status-message'),
    organizations: root.querySelector('#settings-organizations-list'),
    manageParticipation: root.querySelector('#manage-library-participation'),
    organizationCatalog: root.querySelector('#settings-organization-catalog'),
    staffStatus: root.querySelector('#staff-access-status'),
    rosterStatus: root.querySelector('#settings-roster-status'),
    staffVerification: root.querySelector('#staff-verification-status'),
    staffRefresh: root.querySelector('#staff-refresh'),
    staffShowInactive: root.querySelector('#staff-show-inactive'),
    staffCounts: root.querySelector('#staff-roster-counts'),
    staffCreate: root.querySelector('#staff-add-submit'),
    staffCreateToggle: root.querySelector('#staff-add-toggle'),
    staffCreateForm: root.querySelector('#staff-add-form'),
    staffCreateCancel: root.querySelector('#staff-add-cancel'),
    staffEmail: root.querySelector('#staff-add-email'),
    staffRole: root.querySelector('#staff-add-role'),
    staffOrganization: root.querySelector('#staff-add-organization'),
    staffUsers: root.querySelector('#settings-staff-users-list'),
    staffAuditHistory: root.querySelector('#staff-audit-history'),
    saveLogo: root.querySelector('#save-branding-logo'),
    discardLogoDraft: root.querySelector('#discard-branding-draft'),
    clearLogo: root.querySelector('#clear-branding-logo'),
    logo: root.querySelector('#branding-logo'),
    brandingStatus: root.querySelector('#branding-status'),
    brandingPreview: root.querySelector('#branding-preview'),
    brandingPreviewSource: root.querySelector('#branding-preview-source'),
    publicLinks: root.querySelector('#patron-public-links'),
    publicStatus: root.querySelector('#patron-public-url-status'),
    publicUrl: root.querySelector('#patron-public-url'),
    openPortal: root.querySelector('#open-patron-portal'),
    iframeMarkup: root.querySelector('#patron-iframe-markup'),
    loaderMarkup: root.querySelector('#patron-loader-markup'),
    copyStatus: root.querySelector('#patron-copy-status'),
    copyStatusText: root.querySelector('#patron-copy-status > span'),
    crossLibraryLogin: root.querySelector('#allow-any-registered-card-login'),
    crossLibraryLabel: root.querySelector('#cross-library-login-label'),
    crossLibraryHelp: root.querySelector('#cross-library-login-help'),
    crossLibraryUrl: root.querySelector('#cross-library-public-url'),
    saveScope: root.querySelector('#settings-save-scope'),
    saveTitle: root.querySelector('#settings-save-title'),
    saveDetail: root.querySelector('#settings-save-detail')
  };

  const state = {
    staff: null,
    data: null,
    settingsRefreshRequired: false,
    organizations: [],
    organizationsReady: false,
    staffUsers: [],
    staffAccessLoaded: false,
    lastStaffCleanup: null,
    scope: 'system',
    activePanel: 'start',
    baselineSnapshot: [],
    baselineEditors: new Map(),
    baselineTemplates: new Map(),
    scalarIntents: new Map(),
    templateIntents: new Map(),
    scalarDisplays: new Map(),
    baselineOwnership: '',
    pendingDeletedFormats: [],
    savedRejectionTemplateId: '',
    awaitingReload: false,
    conflict: null,
    awaitingReloadMutation: null,
    outcomeUncertain: false,
    unconfirmedMutation: null,
    saving: false,
    loading: null,
    pendingMutation: null,
    visible: false,
    bound: false
  };
  let currentStaffUrlSuggestion = null;
  let acceptedPostmarkToken = false;
  let savedSender = [];
  let pendingCommonAuthorsFocus = false;
  let commonAuthorsReveal = null;
  const commonAuthorsReadOnlyControls = new Set();
  const savedResetEntries = new Map();
  let resetChooserOwner = null;
  const reads = createLatestLoad(), events = new window.AbortController();
  let disposed = false, contextGeneration = 0, drafts = createDraftScope(), scopePreparation = null;
  let promotionTomChoices = new Map();
  let syncSettingsScrolling;
  const isPickerSearch = control => control?.id === 'patron-code-picker' || control === dom.promotionTomSearch;
  const emailTest = createEmailTestController({ root: root.querySelector('#settings-email-test'),
    context: () => ({ ownerKey: actorKey(state.staff), version: state.data?.version,
      organizationId: organizationId(), active: state.visible && state.activePanel === 'smtp' && !disposed,
      ready: Boolean(state.data && String(state.data.orgId) === String(state.scope) && !state.awaitingReload && !state.loading),
      dirty: isDirty(), blocked: Boolean(state.pendingMutation || state.saving || state.outcomeUncertain || state.awaitingReload) }),
    onOperations: onEmailTestOperations, onSubmitted: onEmailTestSubmitted });
  // Capture developer-authored labels before inheritance/status content and
  // runtime template/roster labels are rendered. Draft values never label links.
  const settingsPanelLabels = new Map(dom.nav.map(button => [button.dataset.settingsPanel, button.textContent.trim()]));
  const settingsFields = [...dom.form.elements]
    .filter(control => control.matches('input, textarea, select') && control.id && control.type !== 'hidden' && !control.closest('[data-settings-ignore="true"]'))
    .map(control => {
      const field = control.closest('.settings-field');
      const template = control.closest('.settings-template');
      return { control, key: control.id, panel: control.closest('[data-settings-panel-content]')?.dataset.settingsPanelContent,
        label: [template?.querySelector('legend')?.textContent, field?.querySelector('label, span')?.textContent].filter(Boolean).join(' — ') || 'Settings field',
        scalar: field?.dataset.settingSection ? `${field.dataset.settingSection}.${field.dataset.settingKey}` : null,
        template: template ? `${template.dataset.templateKey}.${control.dataset.templateField}` : null };
    });
  let settingsDraft = registerSettingsDraft();
  let staffCreateDraft = null;
  let polarisTest = null;
  const staffDrafts = new Map(), rosterDrafts = new Set(), staffRows = new Map();
  const previousLibraries = new WeakMap(), rejectedLibraries = new Map();
  const returningStaffEditors = new Set();
  function listen(target, name, handler, capture = false) {
    target?.addEventListener(name, event => { if (!disposed && target.isConnected !== false) return handler(event); }, { signal: events.signal, capture });
  }
  let logoDraftUrl = null;
  let logoPreviewGeneration = 0;
  let copyGeneration = 0, copyFocusEvents = null;
  let notificationGeneration = 0, staffNoticeId = 0;
  let clearGlobalNotification = null;
  let clearOperationNotification = null;
  let clearScopeReadError = null;
  let recoveryFeedback = null;
  let blockedDraftNotice = null;
  let pendingInheritanceNotice = null;
  let pendingResetReveal = null;
  let settingsValidationNotice = null;
  let templateValidationTarget = null;
  const staffFeedback = new Map(), staffValidations = new Map();
  let staffFocusSequence = 0;

  function releaseLogoDraft() {
    if (logoDraftUrl) URL.revokeObjectURL(logoDraftUrl);
    logoDraftUrl = null;
    logoPreviewGeneration += 1;
  }

  function renderScopeHelp() {
    const system = isSystem();
    root.querySelector('#custom-fields-help').textContent = system
      ? 'Custom fields are managed individually by each library. Select a library from the Settings scope dropdown to add or edit custom fields.'
      : 'Add questions to this library’s suggestion form. New fields are hidden by default. Under Format rules, choose Optional or Required for each material format where you want the question to appear.';
    root.querySelector('#material-formats-help').textContent = system
      ? 'Set the default labels, visibility and order of existing formats here. To add a custom format, select a library from the Settings scope dropdown.'
      : 'Customize the formats shown on this library’s suggestion form or add a format just for this library. Use Format rules to choose which fields patrons see for each format.';
    root.querySelector('#auto-claim-rules-help').textContent = system
      ? 'Each library manages its own auto-claim rules. Select a library from the Settings scope dropdown to add or edit rules.'
      : 'Choose a material format and a staff member to automatically assign new requests for that format to them. You can set one rule per format.';
    root.querySelector('#providers-scope-help').textContent = system
      ? 'Add, remove and reorder search providers here. Each library can change a provider’s label, search URL and whether it’s enabled.'
      : 'Change the label, search URL and enabled status of each provider for this library. Providers are added, removed and reordered at System level.';
    root.querySelector('#publication-options-help').textContent = system
      ? 'Each library can use the system list or maintain its own. A custom list replaces the entire system list for that library.'
      : 'Use the system list or customize publication options for this library. A custom list replaces the entire system list.';
    root.querySelector('#common-creators-help').textContent = system
      ? 'Each library can use the system list or customize it. A library’s custom list replaces the entire system list for that library.'
      : 'Use the system list or customize the list of creators for this library. A custom list replaces the entire system list.';
    root.querySelector('#patron-codes-help').textContent = system
      ? 'Each library can replace the system selection of allowed patron codes. Include every code you want to allow by default.'
      : 'Choosing allowed patron codes for this library replaces the system selection. Include every code you want to allow.';
    root.querySelector('#staff-roster-help').textContent = (system
      ? 'Selecting a library filters the roster.'
      : 'The roster is filtered to this library.') +
      ' Changes apply directly to staff accounts. Resetting library settings does not reset staff accounts.';
    root.querySelector('#sender-scope-help').textContent = (system
      ? 'Each library can customize its sender name and email address.'
      : 'Customize the sender name and email address for this library.') +
      ' All libraries share the system’s Postmark connection.';
  }

  function renderCrossLibraryHelp() {
    dom.crossLibraryLabel.textContent = 'Accept purchase suggestions from other libraries’ patrons' +
      (isSystem() ? ' by default' : '');
    dom.crossLibraryHelp.textContent = isSystem()
      ? 'Each library can override this default. When enabled, participating libraries accept suggestions from eligible patrons across the consortium, even if their home library does not participate in ASAP. Each receiving library applies its own rules. When disabled, each library accepts suggestions only from its own patrons.'
      : 'When enabled, eligible patrons with a card from any library in the consortium can submit here, even if their home library does not participate in ASAP. This library handles the requests under its usual rules. When disabled, only patrons whose home library is this library can submit here.';
  }

  function renderPublicLinks(data) {
    retireCopyAttempt();
    const links = object(property(data, 'publicPatron'));
    const savedUrl = stringValue(property(links, 'url'));
    const parsed = URL.canParse(savedUrl) ? new URL(savedUrl) : null;
    const url = data.organization?.active !== false && parsed && ['https:', 'http:'].includes(parsed.protocol) &&
      !parsed.username && !parsed.password ? savedUrl : '';
    dom.publicLinks.hidden = !url;
    dom.publicStatus.textContent = url ? '' : stringValue(property(data, 'publicPatronUnavailableReason'));
    dom.publicUrl.value = url;
    dom.iframeMarkup.value = stringValue(property(links, 'iframe'));
    dom.loaderMarkup.value = stringValue(property(links, 'autoResize'));
    for (const disclosure of dom.publicLinks.querySelectorAll('details')) disclosure.open = false;
    for (const link of [dom.openPortal, dom.crossLibraryUrl]) {
      link.hidden = !url;
      if (url) link.href = url;
      else link.removeAttribute('href');
    }
    delete dom.copyStatus.dataset.copyFailure;
    dom.copyStatusText.textContent = '';
  }

  function renderOverview(data, systemSettings, polaris) {
    root.querySelector('#settings-overview-staff-url').textContent = isSystem()
      ? clean(systemSettings.staffUrl) || 'No Staff URL saved.' : 'Managed at System level.';
    root.querySelector('#settings-overview-polaris').textContent = clean(polaris?.host)
      ? 'Polaris host saved.' : 'No Polaris host saved.';
    root.querySelector('#settings-overview-postmark').textContent = acceptedPostmarkToken
      ? 'A protected System Postmark token is saved.' : 'No System Postmark token saved.';
    root.querySelector('#settings-postmark-summary').textContent = acceptedPostmarkToken
      ? 'A Postmark token is saved at System level.'
      : 'No Postmark token is available in the saved System configuration.';
    root.querySelector('#settings-overview-portal').textContent = dom.publicUrl.value
      ? 'Public URL and embed markup are available for this library.'
      : stringValue(data.publicPatronUnavailableReason);
  }

  function hasSavedLibraryLogo() {
    return state.data?.stored?.libraryOverride?.branding?.hasLogo === true;
  }

  function renderBrandingPreview() {
    if (!state.data) return;
    const stored = object(property(state.data, 'stored'));
    const configured = object(property(stored, 'configuredSystem'));
    const systemBranding = object(property(configured, 'branding'));
    const effective = object(property(state.data, 'effective'));
    const reset = state.scalarIntents.has(LOGO_RESET_KEY);
    const hasLogo = Boolean(property(reset ? systemBranding : effective, 'hasLogo'));
    const imageSource = logoDraftUrl ? 'Unsaved image preview'
      : !hasLogo ? 'No logo configured'
      : isSystem() ? 'Saved system logo'
      : !reset && hasSavedLibraryLogo() ? 'Saved library logo' : 'Inherited system logo';
    const altText = document.getElementById('branding-alt').value;
    const effectiveAlt = stringValue(property(effective, 'logoAltText'));
    const altDescription = altText === effectiveAlt
      ? `Effective alternate text: ${effectiveAlt || 'none'}.`
      : `Unsaved alternate text draft: ${altText || 'none'}. Effective alternate text: ${effectiveAlt || 'none'}.`;
    dom.brandingPreviewSource.textContent = `${imageSource}. ${logoDraftUrl ? 'Only saved images are published. ' : ''}${altDescription}`;
    const generation = ++logoPreviewGeneration;
    dom.brandingPreview.hidden = true;
    dom.brandingPreview.alt = altText;
    if (!logoDraftUrl && !hasLogo) {
      dom.brandingPreview.removeAttribute('src');
      return;
    }
    dom.brandingPreview.onload = () => {
      if (generation === logoPreviewGeneration) dom.brandingPreview.hidden = false;
    };
    dom.brandingPreview.onerror = () => {
      if (generation === logoPreviewGeneration) dom.brandingPreviewSource.textContent += ' Preview image could not be loaded.';
    };
    dom.brandingPreview.src = logoDraftUrl ||
      `/api/asap/config/logo?libraryOrgId=${encodeURIComponent(reset ? 1 : organizationId())}&v=${encodeURIComponent(state.data.version || '')}`;
  }

  function stageLogoReset() {
    if (!state.visible || !canChooseReset() || dom.form.inert || !hasSavedLibraryLogo() ||
        state.scalarIntents.has(LOGO_RESET_KEY)) return;
    releaseLogoDraft();
    dom.logo.value = '';
    dom.discardLogoDraft.hidden = true;
    state.scalarIntents.set(LOGO_RESET_KEY, 'reset');
    dom.brandingStatus.textContent = 'Logo reset pending. Save settings to apply.';
    renderBrandingPreview();
    draftChanged();
    focusInheritancePreview(null, dom.brandingStatus);
  }

  function previewLogoFile() {
    // A different file can have the same input value.
    drafts.touch();
    releaseLogoDraft();
    const file = dom.logo.files?.[0];
    if (file) state.scalarIntents.delete(LOGO_RESET_KEY);
    if (file && ['image/png', 'image/jpeg', 'image/gif'].includes(file.type)) {
      logoDraftUrl = URL.createObjectURL(file);
    }
    renderBrandingPreview();
    dom.brandingStatus.textContent = file
      ? logoDraftUrl ? 'Unsaved image preview. Server validation happens when you save.' : 'This image type cannot be previewed or saved.'
      : '';
    dom.discardLogoDraft.hidden = !file;
    updateDirtyState();
  }

  function retireCopyAttempt() {
    copyGeneration += 1;
    copyFocusEvents?.abort();
    copyFocusEvents = null;
  }

  async function copyPublicValue(button, control, label) {
    if (!state.visible || state.activePanel !== 'patron' || loadingSettings() ||
        button.matches(':disabled') || button.closest('[hidden], [inert]')) return;
    retireCopyAttempt();
    const context = captureSettingsContext();
    const generation = copyGeneration;
    const focusEvents = copyFocusEvents = new window.AbortController();
    let ownsFocus = document.activeElement === button;
    if (ownsFocus) {
      button.addEventListener('blur', () => { ownsFocus = false; }, { once: true, signal: focusEvents.signal });
    }
    const disclosure = control.closest('details');
    const selectText = `${label} could not be copied. Select the text and copy it manually.`;
    const openMarkup = `${label} could not be copied. Open the markup, then select the text and copy it manually.`;
    // Size the feedback before the user can move on to another editor.
    dom.copyStatus.dataset.copyFailure = disclosure ? openMarkup : selectText;
    dom.copyStatusText.textContent = '';
    let copied;
    try {
      await navigator.clipboard.writeText(control.value);
      copied = true;
    } catch {
      copied = false;
    } finally {
      focusEvents.abort();
      if (copyFocusEvents === focusEvents) copyFocusEvents = null;
    }
    if (generation !== copyGeneration || !isSettingsContextCurrent(context) ||
        !state.visible || state.activePanel !== 'patron') return;
    if (copied) {
      dom.copyStatusText.textContent = `${label} copied.`;
      return;
    }
    const target = disclosure?.open === false ? disclosure : control;
    if (ownsFocus && document.activeElement === button && control.isConnected &&
        !control.matches(':disabled') && !control.closest('[hidden], [inert]') &&
        target.checkVisibility?.({ visibilityProperty: true }) !== false) {
      if (disclosure) disclosure.open = true;
      if (control.checkVisibility?.({ visibilityProperty: true }) !== false) {
        focusSettingControl(control);
        control.select();
      }
    }
    dom.copyStatusText.textContent = disclosure && !disclosure.open ? openMarkup : selectText;
  }

  const domainEditors = createSettingsDomainEditors({
    root,
    commonAuthorsFocusTarget,
    onChange: draftChanged,
    onTemplatesRendered: () => placeholders.refresh(),
    onTemplatePin: (fieldResetKey, templateResetKey) => {
      clearResetFeedback(fieldResetKey);
      clearResetFeedback(templateResetKey);
    },
    onInvalidTemplate: (control, message, recheck) => placeholders.showError(control, message, recheck),
    onRetryCodes: retryPatronCodes,
    confirmReset: message => confirmSettings('Use system value?', message, 'Use system value', 'normal', () => !loadingSettings()),
    canRemoveTemplate: template => {
      const id = stringValue(template.id);
      const savedReference = state.savedRejectionTemplateId;
      const draftReference = document.getElementById('outstanding-timeout-rejection-template-id').value;
      if (id && (id === savedReference || id === draftReference)) {
        notify('This rejection template is used by auto-rejection. Change and save the workflow setting before deleting it.', 'error');
        return false;
      }
      return true;
    }
  });

  const placeholders = createEmailTemplatePlaceholders({
    root, panel: root.querySelector('#settings-templates'), listen,
    templateValue: (owner, role, value) => {
      if (owner.matches('.settings-template-row')) return domainEditors.templateValue(owner, role, value);
      const key = owner.dataset.templateKey;
      if (!state.baselineTemplates.has(key)) return value;
      return builtinTemplateField(key, role, value).effective;
    },
    renderEmail: (body, signal) => authorizedJson('/api/asap/staff/settings/email-preview', {
      method: 'POST', body: { ...body, orgId: state.scope }, signal
    }),
    onReveal: () => activatePanel('templates'),
    onValidationError: (control, message) => {
      if (templateValidationTarget) templateValidationTarget = { control, message };
    },
    captureContext: captureSettingsContext, isContextCurrent: isSettingsContextCurrent,
    isActive: () => state.visible && state.activePanel === 'templates' && Boolean(state.data) &&
      !loadingSettings() && !state.saving && !state.pendingMutation && !state.awaitingReload && !state.outcomeUncertain
  });

  const patronPlaceholders = createPatronTextPlaceholders({
    root, panel: root.querySelector('#settings-patron'), listen,
    captureContext: captureSettingsContext, isContextCurrent: isSettingsContextCurrent,
    isActive: () => state.visible && state.activePanel === 'patron' && !state.pendingMutation &&
      !state.awaitingReload && !state.outcomeUncertain
  });

  function isSystem() {
    return state.scope === 'system';
  }

  function buildCurrentStaffUrlSuggestion() {
    try {
      const currentAddress = new URL(window.location.href);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(currentAddress.hostname);
      if (currentAddress.protocol !== 'https:' &&
          !(currentAddress.protocol === 'http:' && loopback)) return null;
      const candidate = new URL('/staff/', currentAddress.origin);
      if (candidate.origin === 'null') return null;
      candidate.username = '';
      candidate.password = '';
      candidate.search = '';
      candidate.hash = '';
      return candidate.href;
    } catch {
      return null;
    }
  }

  function renderCurrentStaffUrlSuggestion(result = '') {
    const candidate = buildCurrentStaffUrlSuggestion();
    const current = URL.canParse(dom.systemStaffUrl.value) ? new URL(dom.systemStaffUrl.value).href : '';
    const matches = candidate && (current === candidate || current === candidate.slice(0, -1));
    currentStaffUrlSuggestion = matches ? null : candidate;
    dom.useCurrentStaffUrl.hidden = !currentStaffUrlSuggestion;
    dom.staffUrlCandidate.textContent = result === 'applied'
      ? 'Staff URL draft updated. Save settings to persist it.'
      : matches ? 'Staff URL matches the current address.'
      : candidate ? `Current address candidate: ${candidate}`
      : 'Current address unavailable. Use HTTPS or HTTP on localhost, 127.0.0.1, or [::1].';
  }

  function captureSettingsContext() {
    return { scope: String(state.scope), staff: actorKey(state.staff), generation: contextGeneration, owner: state.staff };
  }

  function isSettingsContextCurrent(context) {
    return !disposed && context && context.generation === contextGeneration && context.scope === String(state.scope) && context.staff === actorKey(state.staff);
  }

  function createSuggestionLimitPlaceholderPicker() {
    const field = root.querySelector('[data-setting-section="workflow"][data-setting-key="suggestionLimitMessage"]');
    const control = field?.querySelector('#suggestion-limit-message');
    const trigger = field?.querySelector('#suggestion-limit-placeholder-trigger');
    const popup = field?.querySelector('#suggestion-limit-placeholder-picker');
    const status = field?.querySelector('#suggestion-limit-placeholder-status');
    const view = root.ownerDocument.defaultView;
    let opened = null;

    if (!field || !control || !trigger || !popup || !status) return { clear() {}, refresh() {} };
    if (!popup.showPopover) popup.hidden = true;

    function overrideValue() {
      return state.scalarIntents.get('workflow.suggestionLimitMessage') ?? null;
    }

    function editable() {
      if (!state.visible || state.activePanel !== 'workflow' || !state.data || state.pendingMutation ||
          loadingSettings() || state.saving || state.awaitingReload || state.outcomeUncertain || dom.form.inert ||
          dom.form.hidden || !root.contains(field) || !field.isConnected || !control.isConnected ||
          !field.contains(control) || control.disabled ||
          control.readOnly || control.matches(':disabled') || control.closest('[hidden], [inert]')) return false;
      for (let ancestor = control; ancestor; ancestor = ancestor.parentElement) {
        const style = view.getComputedStyle(ancestor);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      }
      return true;
    }

    function clear() {
      const prior = opened;
      opened = null;
      trigger.setAttribute('aria-expanded', 'false');
      status.textContent = '';
      if (popup.showPopover && popup.matches(':popover-open')) popup.hidePopover();
      else if (!popup.showPopover) popup.hidden = true;
      return prior;
    }

    function refresh() {
      clear();
      trigger.disabled = !editable();
    }

    listen(trigger, 'click', () => {
      if (opened) {
        clear();
        return;
      }
      if (!editable()) {
        refresh();
        return;
      }
      const start = control.selectionStart ?? control.value.length;
      const end = control.selectionEnd ?? control.value.length;
      opened = {
        context: captureSettingsContext(), value: control.value, start, end,
        override: overrideValue()
      };
      trigger.setAttribute('aria-expanded', 'true');
      if (popup.showPopover) popup.showPopover();
      else popup.hidden = false;
      const bounds = trigger.getBoundingClientRect();
      const width = Math.min(384, Math.max(160, view.innerWidth - 24));
      popup.style.width = `${width}px`;
      popup.style.maxHeight = `${Math.max(120, view.innerHeight - 24)}px`;
      popup.style.left = `${Math.max(12, Math.min(bounds.left, view.innerWidth - width - 12))}px`;
      const height = popup.getBoundingClientRect().height || popup.offsetHeight;
      popup.style.top = `${Math.max(12, Math.min(bounds.bottom + 4, view.innerHeight - height - 12))}px`;
      popup.querySelector('button[data-suggestion-placeholder]')?.focus({ preventScroll: true });
    });

    listen(popup, 'click', event => {
      const button = event.target.closest('[data-suggestion-placeholder]');
      const saved = opened;
      if (!button || !popup.contains(button) || !saved) return;
      if (button.dataset.suggestionPlaceholder !== 'next_available_date' ||
          !isSettingsContextCurrent(saved.context) || !editable() || control.value !== saved.value ||
          overrideValue() !== saved.override || !popup.contains(root.ownerDocument.activeElement)) {
        clear();
        return;
      }

      const token = '{{next_available_date}}';
      clear();
      insertPlaceholderText(control, token, saved.start, saved.end);
      status.textContent = `Inserted ${token}.`;
    });

    listen(field, 'change', refresh);
    listen(control, 'input', () => { if (opened) clear(); });
    listen(popup, 'toggle', event => { if (event.newState === 'closed' && opened) clear(); });
    listen(root.ownerDocument, 'focusin', event => {
      if (opened && event.target !== trigger && !popup.contains(event.target)) clear();
    });
    listen(root.ownerDocument, 'keydown', event => {
      if (event.key !== 'Escape' || !opened) return;
      event.preventDefault();
      event.stopPropagation();
      clear();
      trigger.focus();
    });
    listen(view, 'resize', clear);
    listen(view, 'blur', clear);
    return { clear, refresh };
  }

  const suggestionLimitPlaceholders = createSuggestionLimitPlaceholderPicker();

  async function confirmSettings(title, message, confirmLabel, tone = 'normal', eligible = () => !state.loading, edits = captureEdits()) {
    const context = captureSettingsContext(), data = state.data, panel = state.activePanel;
    const awaitingReload = state.awaitingReload;
    const isCurrent = () => isSettingsContextCurrent(context) && state.visible && root.isConnected &&
      !state.pendingMutation && state.activePanel === panel && state.data === data &&
      state.awaitingReload === awaitingReload && editsCurrent(edits, true) && eligible();
    return await confirmAction({ title, message, confirmLabel, tone, isCurrent }) && isCurrent();
  }

  function beginSettingsOperation(slot) {
    const operation = reads.begin(slot);
    const context = captureSettingsContext();
    return { ...operation, context };
  }

  function isSettingsOperationCurrent(operation) {
    return operation?.isCurrent() && isSettingsContextCurrent(operation.context);
  }

  function clearBlockedDraftNotice() {
    blockedDraftNotice?.clear();
    if (typeof blockedDraftNotice?.clearNavigation === 'function') blockedDraftNotice.clearNavigation();
    blockedDraftNotice = null;
    dom.draftBlockers.replaceChildren();
    dom.draftBlockers.hidden = true;
  }

  function registerSettingsDraft() {
    return drafts.register({ root: dom.form, kind: 'settings', isDirty: hasSettingsDraft, metadata: settingsDraftDestinations });
  }

  function settingsDraftDestinations() {
    const baseline = new Map(state.baselineSnapshot);
    const [scalarValues = [], templateValues = []] = state.baselineOwnership ? JSON.parse(state.baselineOwnership) : [];
    const scalars = new Map(scalarValues), templates = new Map(templateValues);
    const changed = settingsFields.filter(field => {
      const control = field.control;
      return !sameSnapshot(baseline.get(control.id), controlValue(control)) ||
        field.scalar && scalars.get(field.scalar) !== state.scalarIntents.get(field.scalar) ||
        field.template && templates.get(field.template) !== state.templateIntents.get(field.template);
    });
    const destinations = changed.map(field => ({ key: field.key, panel: field.panel, label: field.label, reveal() {
      const { control } = field;
      if (!control.isConnected || !dom.form.contains(control)) return null;
      openSettingEditor(control);
      if (dom.outstandingTimeoutEmail.contains(control)) {
        dom.outstandingTimeoutEmail.open = true;
        if (control.matches(':disabled')) {
          return dom.outstandingTimeoutEmail.querySelector('summary:not([hidden])') ||
            dom.outstandingTimeoutEmail.querySelector('#outstanding-timeout-send-email');
        }
      }
      return control;
    } }));
    if (promotionTomsChanged(baseline)) {
      destinations.push({ key: dom.promotionToms.id, panel: 'workflow', label: 'Excluded material types',
        reveal: () => dom.promotionToms.querySelector('legend') });
    }
    if (state.scalarIntents.has(LOGO_RESET_KEY)) {
      destinations.push({ key: LOGO_RESET_KEY, panel: 'patron', label: 'Logo image',
        reveal: () => dom.brandingStatus });
    }
    return destinations.concat(domainEditors.draftDestinations());
  }

  function blockerEntries(admission) {
    return (admission.blockers || []).flatMap(blocker => (blocker.metadata?.() || [])
      .map(destination => ({ ...destination, handle: blocker.handle })));
  }

  function renderBlockedDraftNotice(notice, admission) {
    const entries = blockerEntries(admission);
    const message = blockedDraftMessage(admission.blockers);
    if (notice.message !== message) {
      notice.message = message;
      dom.message.textContent = message;
      if (typeof notice.clearNavigation === 'function') notice.clearNavigation();
      notice.clearNavigation = announce(dom.message.textContent, 'warning');
    }
    if (notice.entries?.length === entries.length && entries.every((entry, index) =>
      ['handle', 'key', 'label', 'panel'].every(key => notice.entries[index][key] === entry[key]))) return;
    notice.entries = entries;
    const list = node('ul', { 'aria-label': 'Unsaved drafts blocking this action' });
    for (const entry of entries) {
      const section = settingsPanelLabels.get(entry.panel) || 'Settings';
      const button = node('button', { type: 'button', className: 'secondary-button', text: `Go to ${section} — ${entry.label}` });
      // The opaque owner and destination key stay in this closure, never DOM.
      listen(button, 'click', () => navigateToBlockingDraft(notice, entry.handle, entry.key));
      list.append(node('li', {}, [node('span', { text: `${entry.label} in ${section}.` }), button]));
    }
    dom.draftBlockers.replaceChildren(list);
    dom.draftBlockers.hidden = entries.length === 0;
  }

  function blockedDraftMessage(blockers) {
    const count = blockers.length;
    const guidance = staffDraftGuidance(blockers.map(item => item.handle));
    return `${count} unsaved ${count === 1 ? 'draft is' : 'drafts are'} blocking this action. ` +
      (guidance || 'Save or cancel each listed draft, then retry.');
  }

  function reportDraftRecovery(message) {
    notify(message, 'warning');
    dom.refresh.focus();
  }

  function navigateToBlockingDraft(notice, handle, key) {
    if (!isSettingsContextCurrent(notice.context) || drafts !== notice.scope || !state.staff ||
        state.staff.active === false || !['admin', 'super_admin'].includes(state.staff.role) || !state.visible || !root.isConnected) {
      reportDraftRecovery('This draft belongs to an earlier Settings context. Open Settings for your current access and review current drafts before retrying.');
      return;
    }
    if (state.awaitingReload || state.outcomeUncertain) {
      notifyReview('Refresh settings to reconcile the previous change before reviewing drafts or retrying.', 'warning');
      dom.refresh.focus();
      return;
    }
    if (state.pendingMutation || state.loading || dom.form.hidden || dom.form.inert) {
      reportDraftRecovery('Wait for the current Settings operation to finish, then retry the original action to review its blockers.');
      return;
    }
    const admission = drafts.admit(notice.declaration);
    if (notice !== blockedDraftNotice || admission.reason !== 'competing_draft') {
      reportDraftRecovery('This blocker notice is no longer current. Review current drafts and retry the original action.');
      return;
    }
    const blocker = admission.blockers.find(item => item.handle === handle);
    const destination = blocker?.metadata?.().find(item => item.key === key);
    if (!destination) {
      reportDraftRecovery('That draft is no longer a current blocker. Review current drafts and retry the original action.');
      return;
    }
    if (destination.unavailable) {
      reportDraftRecovery(destination.unavailable);
      return;
    }
    const section = dom.nav.find(button => button.dataset.settingsPanel === destination.panel);
    if (!section || section.hidden || section.disabled || !activatePanel(destination.panel, true) ||
        !isSettingsContextCurrent(notice.context)) return;
    let target = destination.reveal();
    if (!target || !target.isConnected || !dom.form.contains(target)) {
      reportDraftRecovery('This editor is no longer available. Review current drafts or explicitly refresh Settings before retrying.');
      return;
    }
    // A feature can hide/disable its dependent dirty field. Reveal the owning
    // visible group without changing the feature or manufacturing an override.
    if (target.matches(':disabled') || target.closest('[hidden], [inert]')) {
      target = target.closest('.settings-fieldset');
      if (target?.closest('[hidden], [inert]')) return;
      target?.setAttribute('tabindex', '-1');
    }
    if (target && !target.matches('input, select, textarea, button, summary, [tabindex]')) target.setAttribute('tabindex', '-1');
    focusSettingControl(target);
    if (typeof notice.clearNavigation === 'function') notice.clearNavigation();
    notice.clearNavigation = announce(`Showing ${destination.label} in ${settingsPanelLabels.get(destination.panel)}. ${destination.recovery ? `${destination.recovery} ` : ''}Unsaved changes are preserved.`);
  }

  // Staff middleware can refuse any action. Other rejections belong to the
  // endpoint that produced them (AdministrationEndpoints / StaffLifecycleEndpoints).
  function rejectedSettingsWrite(slot, path, { method, body }, error) {
    if (!(error instanceof HttpError) || !error.responseReceived) return false;
    const { status, response } = error;
    const code = response?.code;
    // These provider reads can refuse the request before the write transaction.
    if (status === 502 && method === 'POST') {
      if (slot === 'administration-settings-organization-sync') return code === 'polaris_unavailable';
      if (slot !== 'administration-settings-save') return false;
      return code === 'patron_codes_unavailable' && body.workflow.allowedPatronCodeIds?.length > 0 ||
        code === 'polaris_unavailable' && body.orgId === 'system' && Array.isArray(body.workflow.excludedPromotionToms);
    }
    if (error.outcomeUnknown) return false;
    if (status === 401) return code === 'staff_session_invalid';
    if (status === 403) return code === 'staff_scope_forbidden';
    if (status === 400 && code === 'antiforgery_failed') return true;
    if (slot === 'administration-staff-mutation') {
      // Create has no target version. Deactivation cannot edit an identity.
      const create = path.endsWith('/users');
      if (status === 400) {
        if (code === 'invalid_role_scope') return !create && method !== 'PUT';
        return code === 'organization_not_library' || method !== 'DELETE' && code === 'invalid_staff_user' ||
          (create ? code === 'staff_session_invalid' : code === 'invalid_version');
      }
      if (status === 404) return code === 'organization_not_found' || !create && code === 'not_found';
      return status === 409 && (code === 'staff_invariant_busy' ||
        !create && ['stale_version', 'active_super_admin_required'].includes(code) ||
        method !== 'DELETE' && ['organization_inactive', 'identity_already_exists'].includes(code));
    }
    if (status === 400 && code === 'settings_invalid' && slot !== 'administration-settings-participation') return true;
    if (slot === 'administration-settings-organization-sync') {
      return status === 400 && ['polaris_organizations_empty', 'polaris_organizations_invalid'].includes(code);
    }
    if (status === 404 && code === 'organization_not_found' || status === 409 && code === 'stale_version') return true;
    if (method === 'DELETE') {
      return status === 404 && code === 'format_not_found' ||
        status === 409 && ['format_referenced', 'system_format_durable', 'format_version_required'].includes(code);
    }
    if (slot === 'administration-settings-participation') {
      return status === 400 && code === 'organization_not_library' && path.endsWith('/activate') ||
        status === 409 && code === 'organization_version_required';
    }
    if (status === 409 && ['settings_version_required', 'invalid_settings_version'].includes(code)) return true;
    if (slot === 'administration-settings-reset') return false;
    if (status === 400 && code === 'organization_invalid') return true;
    if (slot === 'administration-settings-logo') return status === 400 && code === 'logo_invalid';
    if (slot !== 'administration-settings-save') return false;
    return status === 409 && code === 'template_referenced' ||
      status === 400 && ['settings_payload_invalid', 'settings_library_only', 'settings_system_only',
        'polaris_context_retired', 'polaris_settings_system_only', 'polaris_host_invalid', 'polaris_identity_invalid',
        'postmark_token_system_only', 'postmark_token_intent_conflict', 'patron_codes_invalid', 'patron_code_unknown'].includes(code);
  }

  function selectedScopeMatchesSettings() {
    return dom.scope.value === state.scope && String(state.data?.orgId) === state.scope;
  }

  function beginSettingsMutation(slot, consumes, preserves = []) {
    if (disposed || !state.staff || !state.visible || !root.isConnected || state.pendingMutation || state.awaitingReload || readOwns()) return null;
    if (!selectedScopeMatchesSettings()) {
      notify('The selected scope does not match the loaded settings. Reload settings before saving.', 'warning');
      return null;
    }
    const declaration = { consumes, preserves };
    const admission = drafts.admit(declaration);
    if (!admission.allowed) {
      clearBlockedDraftNotice();
      if (admission.reason !== 'competing_draft') {
        notify('This action belongs to an earlier draft. Review current Settings or explicitly refresh before retrying.', 'warning');
        return null;
      }
      const message = blockedDraftMessage(admission.blockers);
      const clear = notify(message, 'warning');
      blockedDraftNotice = { declaration, clear, message, context: captureSettingsContext(), scope: drafts };
      renderBlockedDraftNotice(blockedDraftNotice, admission);
      dom.draftBlockers.querySelector('button')?.focus();
      return null;
    }
    clearBlockedDraftNotice();
    const context = captureSettingsContext();
    const operation = { slot, context, owner: context.owner, outcome: 'preparing', consumes, preserves,
      isCurrent: () => isSettingsContextCurrent(context),
      request(path, options) {
        // The receipt keeps confirmed steps while each request owns its outcome.
        operation.outcome = 'preparing';
        return authorizedJson(path, { ...options, beforeDispatch() {
          if (state.pendingMutation !== operation || !operation.isCurrent() || !selectedScopeMatchesSettings() ||
              !drafts.admit(declaration).allowed) {
            throw new Error('Settings changed before the request could be sent. Review the current values.');
          }
          operation.outcome = 'dispatched';
        }, onDispatchFailure(error) {
          if (rejectedSettingsWrite(slot, path, options, error)) operation.outcome = 'rejected';
        } });
      } };
    holdSettingsMutation(operation);
    return operation;
  }

  function recordCommitted(operation, message, configurationScope = null) {
    operation.outcome = 'committed';
    operation.confirmed = message;
    onCommitted(message, operation.owner, operation);
    if (configurationScope !== null) onConfigurationCommitted(operation.owner, configurationScope);
    if (isSettingsOperationCurrent(operation)) {
      state.awaitingReload = true;
      state.awaitingReloadMutation = operation;
      if (operation.consumes === settingsDraft) {
        clearSettingsValidation();
        placeholders.clearValidation();
      }
    }
  }

  function recordFailure(operation, message, report = notify) {
    if (operation.outcome === 'committed') return;
    // A dispatched request without a recognized refusal or a valid receipt
    // remains uncertain, including a malformed success response.
    if (operation.outcome === 'dispatched') operation.outcome = 'uncertain';
    if (operation.confirmed || operation.retirementReason && operation.outcome === 'rejected') {
      reportInterrupted(operation);
    } else if (operation.outcome === 'uncertain') {
      onUnconfirmed(message, operation.owner, operation);
    }
    if (operation.outcome !== 'uncertain' || !isSettingsOperationCurrent(operation)) return;
    state.unconfirmedMutation = operation;
    state.outcomeUncertain = true;
    state.awaitingReload = true;
    if (!operation.confirmed) notifyReview(message, 'error', report);
  }

  function notifyReview(message, kind, report = notify) {
    const review = state.unconfirmedMutation || state.awaitingReloadMutation;
    const clear = report(message, kind);
    if (review && typeof clear === 'function') review.clearNotice = clear;
    return clear;
  }

  function retireMutationReview() {
    const review = state.unconfirmedMutation || state.awaitingReloadMutation;
    review?.clearNotice?.();
    review?.clearDeparture?.();
    if (review?.slot === 'administration-staff-mutation') {
      retireStaffFeedback('action');
      dom.staffVerification.textContent = '';
    }
    state.unconfirmedMutation = null;
    state.outcomeUncertain = false;
    state.awaitingReloadMutation = null;
    state.awaitingReload = false;
  }

  function loadingSettings() {
    return state.loading && state.loading.action !== 'roster';
  }

  // Every Settings write refreshes shared state. A roster read still permits
  // editing unrelated configuration, but cannot overlap a write or another refresh.
  function readOwns(target) {
    const action = state.loading?.action;
    return Boolean(action && (action !== 'roster' || !target || dom.roster.contains(target)));
  }

  function syncOperationLock() {
    const locked = Boolean(state.pendingMutation || state.awaitingReload);
    dom.form.inert = locked || readOwns(dom.form);
    dom.roster.inert = readOwns(dom.roster);
    dom.saveActions.inert = locked || readOwns();
    dom.cancelLoading.hidden = !readOwns();
    dom.organizations.inert = readOwns();
    syncProviderActions();
    renderRosterIssue();
  }

  function syncProviderActions() {
    const locked = !isSystem() || readOwns();
    dom.testPolaris.disabled = locked || Boolean(polarisTest);
    dom.syncOrganizations.disabled = locked || state.pendingMutation?.slot === 'administration-settings-organization-sync';
  }

  function finishSettingsRead(resumeVisit) {
    const read = state.loading;
    if (!read) return;
    const restore = document.activeElement === dom.cancelLoading;
    state.loading = null;
    dom.refresh.disabled = false;
    if (read.action || read.needsRoster) dom.staffRefresh.disabled = false;
    syncOperationLock();
    updateDirtyState();
    placeholders.refresh();
    suggestionLimitPlaceholders.refresh();
    if (restore && state.visible) {
      const target = read.opener;
      const available = target && !target.matches(':disabled') && !target.closest('[hidden], [inert]') &&
        !((dom.form.inert && dom.form.contains(target)) || (dom.saveActions.inert && dom.saveActions.contains(target)));
      (available ? target : dom.refresh).focus();
    }
    // A visit to Staff during a configuration-only Reload had to wait for
    // the lock. Resume that ordinary visit once, including after user Cancel.
    if (resumeVisit && !read.needsRoster && (read.action || !state.staffAccessLoaded) &&
        state.visible && state.activePanel === 'staff' && !state.awaitingReload && !dom.staffRefresh.disabled) {
      void loadStaffAccess({ silent: true });
    }
  }

  function cancelSettingsLoad(resumeVisit = false) {
    state.loading?.abort();
    finishSettingsRead(resumeVisit);
  }

  function holdSettingsMutation(operation) {
    cancelPolarisTest();
    // A completed scope read can still be waiting for navigation consent.
    scopePreparation = null;
    reads.begin('administration-scope').abort();
    const interrupted = state.loading;
    cancelSettingsLoad();
    reads.begin('administration-staff-access').abort();
    reads.begin('administration-patron-codes').abort();
    placeholders.clear();
    suggestionLimitPlaceholders.clear();
    closeWorkflowPickers();
    state.pendingMutation = operation;
    syncOperationLock();
    dom.resetTrigger.disabled = true;
    dom.form.setAttribute('aria-busy', 'true');
    if (interrupted || hasStaffDraft()) updateDirtyState();
  }

  function finishSettingsMutation(operation) {
    if (state.pendingMutation !== operation) return;
    operation.clearWait?.();
    operation.clearDeparture?.();
    state.pendingMutation = null;
    if (!isSettingsContextCurrent(operation.context)) return;
    syncOperationLock();
    dom.form.removeAttribute('aria-busy');
    dom.refresh.disabled = false;
    restoreCommonAuthorsFocus();
    placeholders.refresh();
    suggestionLimitPlaceholders.refresh();
  }

  function cancelSettingsOperations(nextScope) {
    const sameScope = nextScope === state.scope;
    clearResetFeedback();
    clearScopeReadError?.();
    clearScopeReadError = null;
    clearRecoveryFeedback();
    // Staff accounts are global. A scope snapshot cannot verify a committed
    // staff change, even when the new roster uses a different library filter.
    const keepStaffReview = nextScope && state.awaitingReloadMutation?.slot === 'administration-staff-mutation';
    if (!keepStaffReview) retireMutationReview();
    // Editor owners are replaced. Only current read evidence survives same-scope reentry.
    for (const owner of [...staffFeedback.keys(), ...staffValidations.keys()]) {
      if (owner !== 'roster' || !sameScope) retireStaffFeedback(owner);
    }
    if (!sameScope) {
      if (keepStaffReview) {
        state.awaitingReloadMutation.verificationFailure = '';
        setStaffStatus(staffReviewOutcome(state.awaitingReloadMutation), 'warning');
      }
      state.lastStaffCleanup = null;
      clearOperationNotification?.();
      clearOperationNotification = null;
    }
    retireCopyAttempt();
    closeResetActions();
    closeResetChooser();
    state.scalarIntents.delete(LOGO_RESET_KEY);
    clearBlockedDraftNotice();
    clearSettingsValidation();
    emailTest.invalidate();
    state.loading = null;
    dom.staffRefresh.disabled = false;
    dom.cancelLoading.hidden = true;
    placeholders.clear(); patronPlaceholders.clear(); suggestionLimitPlaceholders.clear();
    closeWorkflowPickers();
    placeholders.retireValidationNotice();
    scopePreparation = null;
    cancelPolarisTest();
    dom.syncOrganizations.disabled = !isSystem();
    contextGeneration += 1; drafts.dispose(); drafts = createDraftScope();
    settingsDraft = registerSettingsDraft();
    // Rebuild editors on reentry. Only an accepted roster can invalidate a same-scope receipt.
    if (!sameScope || state.staffAccessLoaded) returningStaffEditors.clear();
    if (sameScope) {
      for (const [id, record] of staffRows) {
        if (record.summary.getAttribute('aria-expanded') === 'true') returningStaffEditors.add(id);
      }
    }
    staffDrafts.clear(); rosterDrafts.clear(); staffRows.clear(); staffCreateDraft = null;
    rejectedLibraries.clear();
    dom.staffUsers.replaceChildren();
    if (!sameScope) dom.staffShowInactive.checked = false;
    dom.staffCounts.textContent = '';
    setStaffCreateOpen(false);
    for (const slot of SETTINGS_OPERATION_SLOTS) reads.begin(slot).abort();
  }

  function cancelPolarisTest() {
    reads.begin('administration-polaris-test').abort();
    polarisTest = null;
    syncProviderActions();
    clearPolarisFeedback();
  }

  function clearPolarisFeedback() {
    for (const result of [dom.polarisResult, dom.syncResult]) {
      result.textContent = '';
      result.className = 'settings-result';
    }
    dom.polarisAnnouncement.textContent = '';
  }

  function setPolarisFeedback(result, message, kind = '') {
    clearPolarisFeedback();
    result.textContent = message;
    result.className = `settings-result${kind ? ` ${kind}` : ''}`;
    dom.polarisAnnouncement.textContent = message;
  }

  function organizationId() {
    return isSystem() ? 1 : Number(state.scope);
  }


  function acceptOrganizationCatalog(rows) {
    rejectedLibraries.clear();
    state.organizations = rows;
    state.organizationsReady = true;
  }

  function scopedStaffOrganizationId() {
    if (!state.staff) return null;
    if (state.staff.role !== 'super_admin') return clean(state.staff.organizationId);
    return isSystem() ? null : clean(state.scope);
  }

  function scopedStaffLabel() {
    const scope = scopedStaffOrganizationId();
    if (!scope) return 'all organizations';
    const organization = state.organizations.find(item => String(item.id) === String(scope));
    return organization?.name || `organization ${scope}`;
  }

  function roleLabel(role) {
    if (role === 'super_admin') return 'Super admin';
    if (role === 'admin') return 'Library admin';
    return 'Staff';
  }

  function roleChoices() {
    const roles = state.staff?.role === 'super_admin'
      ? ['super_admin', 'admin', 'staff']
      : ['admin', 'staff'];
    return roles.map(role => ({ value: role, label: roleLabel(role) }));
  }

  function eligibleStaffLibrary(item, role, user) {
    if (!isLibraryOrganization(item)) return false;
    if (state.staff?.role !== 'super_admin' && item.id !== Number(state.staff?.organizationId)) return false;
    const rejection = rejectedLibraries.get(item.id);
    if (rejection && rejection !== 'organization_inactive') return false;
    // Metadata on unchanged access and edits to inactive accounts do not grant access.
    return item.isActive && !rejection || user?.active === false ||
      user?.role === role && user.organizationId === item.id;
  }

  function organizationChoices(role, user) {
    if (role === 'super_admin') return [{ value: '1', label: 'System level' }];
    const organizations = state.organizations.filter(item => eligibleStaffLibrary(item, role, user));
    return byDisplayLabel(organizations, item => item.name || `Library ${item.id}`).map(item => ({
      value: String(item.id),
      label: item.name || `Library ${item.id}`
    }));
  }

  function replaceSelectOptions(select, options, selected, unavailable) {
    const value = String(selected ?? '');
    const choices = options.map(option => node('option', { value: option.value, text: option.label }));
    // Keep the original value for draft comparisons, even when it cannot be submitted.
    if (!options.some(option => option.value === value)) {
      choices.unshift(node('option', { value, text: unavailable, disabled: true }));
    }
    select.replaceChildren(...choices);
    select.value = value;
  }

  function populateStaffLibrary(role, organization, user, selected = organization.value) {
    const system = role.value === 'super_admin';
    if (selected !== '1') previousLibraries.set(organization, selected);
    const library = system ? '1' : previousLibraries.get(organization) || '';
    const choices = organizationChoices(role.value, user);
    replaceSelectOptions(organization, choices, library, library ? `Library ${library} (unavailable)`
      : choices.length ? 'Select a library' : 'No available libraries');
    organization.disabled = system || state.staff?.role !== 'super_admin';
    retireCorrectedStaffSelection(role, organization);
    const validation = staffValidations.get(organization);
    if (validation) {
      const correction = libraryCorrection(organization);
      if (validation.correction.textContent !== correction) validation.correction.textContent = correction;
    } else if (library && organization.selectedOptions[0]?.disabled && !organization.closest('[hidden]') &&
        !staffRows.get(user?.id)?.conflict) {
      showStaffValidation(organization, libraryCorrection(organization), false);
    }
  }

  function refreshStaffLibraries() {
    populateStaffCreateControls();
    for (const record of staffRows.values()) record.refreshLibrary();
  }

  function cleanupSummary(cleanup) {
    const value = object(cleanup);
    return `Cleanup: ${Number(property(value, 'rulesDeactivated') || 0)} auto-claim rules deactivated; ` +
      `${Number(property(value, 'openTitleClaimsCleared') || 0)} open title claims cleared; ` +
      `${Number(property(value, 'openAdditionalCopyClaimsCleared') || 0)} open additional-copy claims cleared.`;
  }

  function validStaffAccount(user) {
    return user !== null && typeof user === 'object' && !Array.isArray(user) &&
      isCanonicalPositiveInt64Id(user.id) && isNonemptyString(user.version) &&
      typeof user.active === 'boolean' && ['staff', 'admin', 'super_admin'].includes(user.role) &&
      Number.isSafeInteger(user.organizationId) && user.organizationId <= 2147483647 &&
      (user.role === 'super_admin' ? user.organizationId === 1 : user.organizationId > 1) &&
      ['userPrincipalName', 'displayName', 'notificationEmail'].every(key => user[key] === null || typeof user[key] === 'string');
  }

  function validStaffLifecycleResponse(response, method, expectedStaffId) {
    const user = response?.user;
    const cleanup = response?.cleanup;
    const cleanupCounts = ['rulesDeactivated', 'openTitleClaimsCleared', 'openAdditionalCopyClaimsCleared'];
    return validStaffAccount(user) &&
      (expectedStaffId === null || user.id === String(expectedStaffId)) &&
      cleanup !== null && typeof cleanup === 'object' && !Array.isArray(cleanup) &&
      cleanupCounts.every(key => Number.isSafeInteger(cleanup[key]) && cleanup[key] >= 0) &&
      (method !== 'DELETE' || user.active === false) && (method !== 'POST' || user.active === true);
  }

  // The current scope owns one read result. Each submitted draft or account action
  // owns its rejection. Progress and receipts can replace only the transient action.
  function setStaffStatus(message, kind = '', owner = 'action', identity = null) {
    const notice = node('div', { className: kind ? 'settings-result ' + kind : 'settings-result', text: message });
    staffFeedback.get(owner)?.clear();
    staffFeedback.set(owner, { notice, kind, identity, clear: () => notice.remove() });
    dom.staffStatus.append(notice);
    renderStaffStatus();
    return () => {
      if (staffFeedback.get(owner)?.notice === notice) retireStaffFeedback(owner);
    };
  }

  function renderStaffStatus() {
    // A non-atomic status announces the changed child. Do not move existing
    // corrections when another action starts, fails or completes.
    // Rejections are keyed by the submitted draft or account. A transient
    // action or roster retry alone should not relabel an unchanged correction.
    const identifyEditors = staffValidations.size > 1 || [...staffFeedback.keys()].some(owner => typeof owner !== 'string');
    for (const { label, editor } of staffValidations.values()) {
      const prefix = identifyEditors ? editor + ' — ' : '';
      if (label.textContent !== prefix) label.textContent = prefix;
    }
    const kind = staffFeedback.get('action')?.kind ?? staffFeedback.values().next().value?.kind ?? (staffValidations.size ? 'error' : '');
    dom.staffStatus.className = kind ? 'settings-result ' + kind : 'settings-result';
  }

  function staffEditorLabel(account) {
    if (!account) return 'Add staff';
    return clean(account.user.userPrincipalName) || staffUserDisplay(account.user) + ' (' + account.id + ')';
  }

  function showStaffValidation(control, message, focus = true) {
    if (focus) retireStaffFeedback('action');
    const previous = staffValidations.get(control);
    previous?.notice.remove();
    const editor = staffEditorLabel(staffRows.get(control.closest('[data-staff-id]')?.dataset.staffId));
    const label = node('strong');
    const correction = node('span', { id: 'staff-validation-' + ++staffNoticeId, text: message });
    const notice = node('div', { className: 'settings-result error' }, [label, correction]);
    const help = previous ? previous.help : control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby', [help, correction.id].filter(Boolean).join(' '));
    staffValidations.set(control, { notice, label, editor, help, correction, value: control.value });
    dom.staffStatus.append(notice);
    renderStaffStatus();
    if (focus) control.focus();
  }

  function retireStaffFeedback(...owners) {
    let changed = false;
    for (const owner of owners) {
      const validation = staffValidations.get(owner);
      if (validation) {
        if (validation.help) owner.setAttribute('aria-describedby', validation.help);
        else owner.removeAttribute('aria-describedby');
        validation.notice.remove();
        staffValidations.delete(owner);
        changed = true;
      }
      const result = staffFeedback.get(owner);
      if (result) {
        result.clear();
        staffFeedback.delete(owner);
        changed = true;
      }
    }
    if (changed) renderStaffStatus();
  }

  function retireReplacedValidation(control, validationAtReadStart) {
    const validation = staffValidations.get(control);
    if (validation && validationAtReadStart?.get(control) === validation && control.value !== validation.value) {
      retireStaffFeedback(control);
    }
  }

  function staffReviewOutcome(review) {
    return review.outcome === 'uncertain' ? 'The staff change is still uncertain.' : 'The staff change committed.';
  }

  function uncertainDeparture(action) {
    if (state.unconfirmedMutation?.confirmed) return `${state.unconfirmedMutation.confirmed} Reload settings to verify the uncertain format deletion before ${action}.`;
    return state.unconfirmedMutation?.slot === 'administration-staff-mutation'
      ? `The uncertain staff change must be verified before ${action}.`
      : `Reload current settings to verify the uncertain change before ${action}.`;
  }

  function renderRosterIssue() {
    // Keep the read evidence until a current roster succeeds. Drafts and
    // available actions can change independently while that evidence applies.
    const checking = dom.staffRefresh.disabled || state.loading;
    const review = state.unconfirmedMutation || state.awaitingReloadMutation;
    if (review?.slot === 'administration-staff-mutation') {
      const guidance = checking ? 'Checking staff access.' : 'Use Reload settings to review saved staff access.';
      const detail = [staffReviewOutcome(review), guidance, review.verificationFailure].filter(Boolean).join(' ');
      if (dom.staffVerification.textContent !== detail) dom.staffVerification.textContent = detail;
    }
    const failure = staffFeedback.get('roster');
    let message = failure ? 'The staff roster could not be refreshed. ' + failure.notice.textContent : '';
    if (message) {
      if (hasStaffDraft()) message += ' Staff drafts are retained.';
      if (hasSettingsDraft()) message += ' Settings edits are retained.';
      if (checking) message += ' Reload in progress.';
      else if (state.pendingMutation) message += ' Wait for the current change to finish.';
      else if (state.awaitingReload) message += ' Use Reload settings to retry.';
      else message += ' Use Refresh roster in Staff access to retry.';
    }
    if (state.loading?.action === 'roster') message = 'Loading staff access. ' + message;
    if (dom.rosterStatus.textContent !== message) dom.rosterStatus.textContent = message;
  }

  function queueStaffReveal(control) {
    if (!control?.matches?.('input, select, textarea, button') || !control.closest('#settings-staff')) return;
    const context = captureSettingsContext(), sequence = ++staffFocusSequence;
    const reveal = () => {
      if (sequence !== staffFocusSequence || !isSettingsContextCurrent(context) || !state.visible || state.activePanel !== 'staff' ||
          state.pendingMutation || state.loading || dom.form.inert || document.activeElement !== control ||
          control.matches(':disabled, :active') || control.closest('[hidden], [inert]')) return;
      // Leave the pointer target in place until its native click can complete.
      if (control.matches('button:not(:focus-visible)')) return;
      control.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    window.requestAnimationFrame?.(reveal);
  }

  function clearRecoveryFeedback() {
    state.conflict?.clear();
    state.conflict = null;
    const feedback = recoveryFeedback;
    recoveryFeedback = null;
    feedback?.clear?.();
  }

  function notify(message, kind = '') {
    clearBlockedDraftNotice();
    const generation = ++notificationGeneration;
    dom.message.textContent = message || '';
    dom.message.className = `settings-message${kind ? ` ${kind}` : ''}`;
    const clearAnnouncement = announce(message || '', kind);
    clearGlobalNotification = typeof clearAnnouncement === 'function' ? clearAnnouncement : null;
    const clear = () => {
      if (notificationGeneration === generation) {
        dom.message.textContent = '';
        dom.message.className = 'settings-message';
      }
      if (typeof clearAnnouncement === 'function') clearAnnouncement();
    };
    clear.isCurrent = () => notificationGeneration === generation && clearAnnouncement?.isCurrent?.() !== false;
    clear.update = text => {
      if (notificationGeneration === generation) dom.message.textContent = text;
      clearAnnouncement?.update?.(text);
    };
    return clear;
  }

  function notifyOperation(message, kind) {
    clearOperationNotification = notify(message, kind);
    return clearOperationNotification;
  }

  function notifyMutationOutcome(message, kind) {
    const detail = state.awaitingReloadMutation && recoveryFeedback?.message;
    const clear = notifyOperation(detail ? `${message} ${detail}` : message, kind);
    // The combined announcement replaces the read error's notification generation.
    if (state.awaitingReloadMutation) recoveryFeedback = { ...recoveryFeedback, clear };
    return clear;
  }

  function notifyFooterOutcome(message, kind) {
    const clear = notifyMutationOutcome(message, kind);
    if (state.visible && !root.classList.contains('bounded')) {
      dom.message.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    }
    return clear;
  }

  const cleanConflictMessage = 'These settings changed elsewhere. Reload current settings before making changes.';

  function reportConflict(action) {
    const retained = isDirty();
    const message = retained
      ? `These settings changed elsewhere. Your edits are retained. Copy any edits you need to keep, then discard changes and reload before ${action}.`
      : cleanConflictMessage;
    // A diagnostic can report its read failure in a separate live region.
    // The original conflict still owns its own header and status generation.
    state.conflict = { retained, clear: notifyFooterOutcome(message, 'error') };
  }

  function restoreSettingsActionFocus(hadFocus, target = dom.refresh) {
    const focus = document.activeElement;
    if (hadFocus && state.visible && target.isConnected && !target.matches(':disabled') &&
        !target.closest('[hidden], [inert]') && target.checkVisibility?.({ visibilityProperty: true }) !== false &&
        (focus === document.body || dom.saveBar.contains(focus))) target.focus();
  }

  function restoreRosterFocus(hadFocus) {
    restoreSettingsActionFocus(hadFocus && document.activeElement === document.body,
      dom.staffRefresh.disabled ? dom.staffShowInactive : dom.staffRefresh);
  }

  function hasSettingsDraft() {
    return state.data !== null && !state.awaitingReloadMutation &&
      settingsDraftChanged(state.baselineSnapshot, state.baselineOwnership);
  }

  function settingsDraftChanged(snapshot, ownership) {
    return !sameSnapshot(snapshot, snapshotForm(dom.form)) || ownership !== ownershipSnapshot();
  }

  function ownershipSnapshot() {
    return JSON.stringify([[...state.scalarIntents], [...state.templateIntents], domainEditors.snapshot()]);
  }

  function isDirty() { return !disposed && drafts.isDirty(); }

  function hasStaffDraft() { return [...staffDrafts.values()].some(draft => draft.dirty()); }

  function staffDraftGuidance(handles = staffDrafts.keys()) {
    const instructions = new Set();
    const competing = 'Copy edits you need to keep, then cancel competing staff edits or revert other Settings changes.';
    let editable = false;
    for (const handle of handles) {
      if (handle === settingsDraft && hasStaffDraft()) {
        instructions.add(competing);
        continue;
      }
      const draft = staffDrafts.get(handle);
      if (!draft?.dirty()) continue;
      if (state.pendingMutation) return 'Wait for the current change to finish before reviewing staff edits.';
      const recovery = draft.recovery();
      if (recovery) instructions.add(recovery);
      else if (!drafts.admit({ consumes: handle, preserves: draft.preserves?.() }).allowed) instructions.add(competing);
      else if (handle === staffCreateDraft) instructions.add('Use Add staff or cancel the new account.');
      else editable = true;
    }
    if (editable) instructions.add(instructions.size
      ? 'In other editable staff accounts, save or cancel changes.'
      : 'Save changes in each staff editor, or cancel the edits.');
    return [...instructions].join(' ');
  }

  function staffCorrection(email, role, organization) {
    return !clean(email.value) || !email.validity.valid || invalidStaffSelection(role, organization)
      ? 'Correct invalid staff entries or cancel those edits.' : null;
  }

  function registerStaffDraft(ownerRoot, controls, kind, metadata) {
    const baseline = controls.map(control => control.value);
    const dirty = () => ownerRoot.isConnected && state.staff !== null && !state.awaitingReloadMutation && controls.some((control, index) => control.value !== baseline[index]);
    const handle = drafts.register({ root: ownerRoot, kind, isDirty: dirty, metadata });
    staffDrafts.set(handle, { root: ownerRoot, dirty,
      recovery: () => staffCorrection(...controls) });
    return handle;
  }

  function resetStaffCreateDraft(validationAtReadStart) {
    retireStaffFeedback(staffCreateDraft);
    const controls = [dom.staffEmail, dom.staffRole, dom.staffOrganization];
    if (!validationAtReadStart) retireStaffFeedback(...controls);
    drafts.release(staffCreateDraft); staffDrafts.delete(staffCreateDraft);
    dom.staffEmail.value = '';
    // Ordinary option refresh preserves selections. A new draft starts at the accepted scope.
    populateStaffCreateControls(true);
    for (const control of controls) retireReplacedValidation(control, validationAtReadStart);
    staffCreateDraft = registerStaffDraft(dom.staffEmail.closest('fieldset'), controls, 'new staff user', () => [{
        key: 'create', panel: 'staff', label: 'New staff-account draft',
        reveal() { setStaffCreateOpen(true); return dom.staffEmail; }
      }]);
  }

  // Capture only edits, never clean mounted owners. A read can still accept
  // after a full reversion. A decision must describe the same set of edits.
  function captureEdits(staffOnly = false) {
    const values = new Map();
    for (const [handle, draft] of staffDrafts) {
      const edit = drafts.lifetime(handle);
      if (edit) values.set(edit, controlSnapshot(draft.root));
    }
    const staffCount = values.size;
    if (!staffOnly) {
      const edit = drafts.lifetime(settingsDraft);
      if (edit) values.set(edit, JSON.stringify([snapshotForm(dom.form), ownershipSnapshot()]));
    }
    return { values, staffOnly, staffCount, file: staffOnly ? null : dom.logo.files?.[0] };
  }

  function editsCurrent(authorized, exact = false) {
    const current = captureEdits(authorized.staffOnly);
    if (current.file !== authorized.file || exact && authorized.values.size !== current.values.size) return false;
    for (const [edit, value] of current.values) {
      if (authorized.values.get(edit) !== value) return false;
    }
    return true;
  }

  function loadingMessage() {
    if (state.loading?.action === 'roster') return 'Loading staff access...';
    return state.loading?.action === 'discard' ? 'Discarding settings changes...' : 'Loading settings...';
  }

  function updateDirtyState(keepPatronCodeOpen = false) {
    renderRosterIssue();
    syncPatronCodeConfiguration(keepPatronCodeOpen);
    if (blockedDraftNotice) {
      const admission = drafts.admit(blockedDraftNotice.declaration);
      if (admission.allowed || admission.reason === 'invalid_owner' || admission.reason === 'invalid_preservation') clearBlockedDraftNotice();
      else if (admission.reason === 'competing_draft') renderBlockedDraftNotice(blockedDraftNotice, admission);
    }
    const dirty = isDirty();
    const settingsDirty = hasSettingsDraft();
    const readFailure = recoveryFeedback?.message;
    if (!dirty && state.conflict?.retained) {
      state.conflict.retained = false;
      state.conflict.clear.update(cleanConflictMessage);
    }
    const conflicted = Boolean(state.conflict);
    const catalogUnavailable = state.data !== null && isSystem() && !state.organizationsReady && !state.loading;
    const discarding = state.loading?.action === 'discard';
    const needsAttention = dirty || discarding || conflicted || state.awaitingReload || state.outcomeUncertain ||
      state.saving || catalogUnavailable || Boolean(readFailure);
    const hidingFocusedDiscard = !dirty && !dom.discard.hidden && document.activeElement === dom.discard;
    dom.saveBar.classList.toggle('attention', needsAttention);
    dom.saveBar.hidden = !needsAttention;
    dom.save.disabled = !settingsDirty || conflicted || state.awaitingReload || state.saving ||
      (isSystem() && (state.loading || !state.organizationsReady));
    const brandingLocked = conflicted || state.awaitingReload || Boolean(state.pendingMutation) || readOwns();
    const logoReset = state.scalarIntents.has(LOGO_RESET_KEY);
    dom.saveLogo.disabled = brandingLocked || logoReset;
    dom.clearLogo.disabled = brandingLocked || !isSystem() && (logoReset || !hasSavedLibraryLogo());
    dom.discard.hidden = !dirty;
    if (hidingFocusedDiscard) restoreSettingsActionFocus(true);
    dom.discard.disabled = Boolean(state.loading);
    dom.saveTitle.textContent = state.outcomeUncertain ? 'Outcome uncertain; reload needed'
      : conflicted ? dirty ? 'Conflict; edits retained' : 'Conflict; reload needed'
      : state.awaitingReload ? 'Saved; reload needed'
      : state.saving ? 'Saving settings…' : dirty ? 'Unsaved changes' : catalogUnavailable ? 'Reload needed' : 'No unsaved changes';
    const canDiscard = dirty && !state.loading && !state.pendingMutation && !state.awaitingReload;
    const canRetryDiscard = recoveryFeedback?.action === 'discard' && canDiscard;
    const guidance = state.outcomeUncertain
      ? state.unconfirmedMutation?.confirmed
        ? uncertainDeparture('editing again')
        : 'The request may have committed. Reload current settings before retrying.'
      : conflicted
      ? canDiscard ? 'Copy any edits you need to keep, then discard changes and reload current settings before saving again.'
        : 'Reload current settings before saving again.'
      : state.awaitingReload
      ? 'The save committed. Reload current settings before editing again.'
      : catalogUnavailable && !canRetryDiscard
      ? 'The organization list is unavailable or incomplete. Reload settings before saving.'
      : canRetryDiscard ? 'Try Discard changes again.'
      : readFailure ? 'Try Reload again.' : '';
    const detail = state.loading && (guidance || state.loading.action) ? loadingMessage()
      : [readFailure, guidance, settingsValidationNotice?.message].filter(Boolean).join(' ');
    dom.saveDetail.textContent = detail || (dirty ? staffDraftGuidance() : '');
    dom.resetTrigger.hidden = isSystem() || !state.data;
    dom.reset.disabled = !canResetAll();
    dom.resetIndividual.disabled = !canChooseReset();
    dom.resetTrigger.disabled = dom.reset.disabled && dom.resetIndividual.disabled;
    for (const row of staffRows.values()) row.sync();
    emailTest.sync();
  }

  function clearResetFeedback(key) {
    // The chooser can announce a different pending reset while the Settings notice remains visible.
    if (pendingInheritanceNotice && (!key || pendingInheritanceNotice.key === key)) {
      pendingInheritanceNotice.clear();
      pendingInheritanceNotice = null;
    }
    if (pendingResetReveal && (!key || pendingResetReveal.key === key)) {
      pendingResetReveal.clear();
      pendingResetReveal = null;
    }
  }

  function draftChanged(event) {
    const target = event?.target;
    if (target === dom.staffShowInactive || isPickerSearch(target) || target?.closest?.('.settings-template-preview')) return;
    if (commonAuthorsReveal) syncCommonAuthorsOptions();
    drafts.touch(target);
    if (event?.resetLabel) drafts.touch();
    refreshSettingsValidation();
    updateDirtyState();
    if (event?.resetLabel) {
      clearResetFeedback();
      pendingInheritanceNotice = {
        key: event.resetKey,
        clear: notify(`${event.resetLabel}: using the System value is pending. Save settings to apply.`)
      };
    }
  }

  function rawSection(section) {
    const library = state.data?.stored?.libraryOverride;
    const system = state.data?.stored?.configuredSystem;
    if (section === 'workflow') return isSystem() ? system?.workflow : library?.workflow;
    if (section === 'patron') return isSystem() ? system?.patron : library?.patron;
    if (section === 'email') return isSystem() ? system?.email : library?.email;
    if (section === 'branding') return isSystem() ? system?.branding : library?.branding;
    return null;
  }

  function hasRawOverride(section, key) {
    return property(rawSection(section), key) !== null && property(rawSection(section), key) !== undefined;
  }

  function fieldInput(field) {
    return field.querySelector('input, textarea, select');
  }

  function renderPromotionToms(choices, saved) {
    const loaded = Array.isArray(saved);
    const selected = loaded ? saved : [];
    promotionTomChoices = new Map((choices || []).map(tom => [tom.searchCode, tom.description || tom.searchCode]));
    for (const code of selected) {
      if (!promotionTomChoices.has(code)) promotionTomChoices.set(code, null);
    }
    dom.promotionToms.disabled = !isSystem() || !choices?.length || !loaded;
    closePromotionTomPicker();
    dom.promotionTomSearch.value = '';
    renderPromotionTomChips(selected);
    root.querySelector('#promotion-toms-summary').textContent = 'Exclusions are managed at System level.' +
      (loaded ? ` ${selected.length} selected.` : '');
    root.querySelector('#promotion-toms-status').textContent = !choices?.length
      ? 'Polaris TOM choices are unavailable. Reload settings to retry.'
      : !loaded ? 'Saved exclusions are unavailable. Reload settings to retry.' : '';
  }

  function promotionTomLabel(code) {
    return promotionTomChoices.get(code) ?? `${code} (saved code, description unavailable)`;
  }

  function renderPromotionTomChips(codes) {
    const selected = [...new Set(codes)].sort();
    dom.promotionTomSelection.value = JSON.stringify(selected);
    dom.promotionTomCount.textContent = `· ${selected.length} selected`;
    dom.promotionTomChips.replaceChildren(...selected.map(code => {
      const label = promotionTomLabel(code);
      return node('li', { 'data-tom-code': code }, [
        node('span', { text: label }),
        node('button', { type: 'button', className: 'settings-picker-remove', disabled: dom.promotionToms.disabled,
          'aria-label': `Remove ${label}`, text: '×' })
      ]);
    }));
  }

  function canEditPromotionToms() {
    return !disposed && state.visible && state.activePanel === 'workflow' && state.data &&
      isSystem() && state.staff?.role === 'super_admin' && !scopePreparation?.isCurrent() &&
      !loadingSettings() && !state.pendingMutation && !state.saving && !state.awaitingReload &&
      !dom.promotionToms.disabled && !dom.form.hidden && !dom.form.inert;
  }

  function closePromotionTomPicker() {
    dom.promotionTomOptions.hidden = true;
    dom.promotionTomOptions.replaceChildren();
    dom.promotionTomSearch.setAttribute('aria-expanded', 'false');
    dom.promotionTomSearch.removeAttribute('aria-activedescendant');
    dom.promotionTomEmpty.textContent = '';
  }

  function closeWorkflowPickers() {
    closePromotionTomPicker();
    domainEditors.closeCodePicker();
  }

  function positionPromotionTomPicker({ reveal = false, keyboardOption } = {}) {
    const search = dom.promotionTomSearch;
    const list = dom.promotionTomOptions;
    // An independent reposition can grow the list before its pending scroll event.
    // Only a row validated by the initiating keystroke can survive its own reflow.
    const active = keyboardOption ?? activePromotionTomOption();
    if (document.activeElement === search && search.getClientRects().length) {
      const pane = root.classList.contains('bounded') ? dom.scroller : null;
      if (!positionSettingsPicker(search, list, pane, reveal)) return closePromotionTomPicker();
      if (keyboardOption && list.contains(keyboardOption)) scrollPickerOption(list, keyboardOption);
    }
    // Validate the final list position, including while its scrollbar owns focus.
    return active && activePromotionTomOption();
  }

  function openPromotionTomPicker() {
    if (!canEditPromotionToms()) return;
    const query = dom.promotionTomSearch.value.trim().toLowerCase();
    const selected = JSON.parse(dom.promotionTomSelection.value);
    const options = [...promotionTomChoices].filter(([code, description]) =>
      code.toLowerCase().includes(query) || description?.toLowerCase().includes(query));
    dom.promotionTomOptions.replaceChildren(...options.map(([code, label]) => node('div', {
      id: `promotion-tom-option-${code}`, role: 'option', 'data-tom-code': code, 'aria-selected': selected.includes(code)
    }, [
      node('span', { text: label && label !== code ? `${label} (${code})` : promotionTomLabel(code) }),
      node('span', { className: 'settings-picker-selected', 'aria-hidden': 'true', text: ' · Selected' })
    ])));
    dom.promotionTomSearch.removeAttribute('aria-activedescendant');
    dom.promotionTomOptions.scrollTop = 0;
    dom.promotionTomOptions.hidden = options.length === 0;
    dom.promotionTomSearch.setAttribute('aria-expanded', String(options.length > 0));
    dom.promotionTomEmpty.textContent = options.length ? '' : 'No material types match this search.';
    positionPromotionTomPicker({ reveal: true });
  }

  function selectPromotionTom(option, { keyboard = false } = {}) {
    if (!canEditPromotionToms() || !option || dom.promotionTomOptions.hidden ||
        !dom.promotionTomOptions.contains(option)) return;
    const code = option.dataset.tomCode;
    const selected = JSON.parse(dom.promotionTomSelection.value);
    const hasCode = selected.includes(code);
    renderPromotionTomChips(hasCode ? selected.filter(value => value !== code) : [...selected, code]);
    option.setAttribute('aria-selected', String(!hasCode));
    const footerHidden = dom.saveBar.hidden;
    draftChanged();
    const footerChanged = footerHidden !== dom.saveBar.hidden;
    if (footerChanged) {
      // A pending scroll can run before ResizeObserver and dismiss the open list
      // against the shrunken pane before Settings switches to document scrolling.
      syncSettingsScrolling?.();
    }
    if (keyboard || footerChanged) {
      positionPromotionTomPicker({ reveal: keyboard && footerChanged, keyboardOption: keyboard ? option : null });
    }
  }

  function activePromotionTomOption() {
    const list = dom.promotionTomOptions;
    const active = list.querySelector('[data-active]');
    const pane = root.classList.contains('bounded') ? dom.scroller : null;
    if (active && !isPickerOptionVisible(list, active, pane)) {
      active.removeAttribute('data-active');
      dom.promotionTomSearch.removeAttribute('aria-activedescendant');
      return null;
    }
    return active;
  }

  function promotionTomKeydown(event) {
    const list = dom.promotionTomOptions;
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      if (!event.repeat) {
        selectPromotionTom(positionPromotionTomPicker(), { keyboard: true });
      }
    } else if (event.key === 'Escape' && (!list.hidden || dom.promotionTomEmpty.textContent)) {
      event.preventDefault();
      event.stopPropagation();
      closePromotionTomPicker();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && canEditPromotionToms() && !event.isComposing) {
      event.preventDefault();
      if (list.hidden) openPromotionTomPicker();
      const active = activePromotionTomOption();
      const next = event.key === 'ArrowDown' ? active?.nextElementSibling || list.firstElementChild
        : active?.previousElementSibling || list.lastElementChild;
      if (!next) return;
      active?.removeAttribute('data-active');
      next.setAttribute('data-active', '');
      dom.promotionTomSearch.setAttribute('aria-activedescendant', next.id);
      scrollPickerOption(list, next);
    }
  }

  function promotionTomsChanged(baseline) {
    return !dom.promotionToms.disabled &&
      baseline.get(dom.promotionTomSelection.id) !== dom.promotionTomSelection.value;
  }

  function syncPatronCodeConfiguration(keepOpen = false) {
    const enabled = dom.patronCodeEnabled.checked;
    const summary = dom.patronCodeConfiguration.querySelector('summary');
    if (summary.hidden !== enabled) {
      dom.patronCodeConfiguration.open = enabled || keepOpen;
      summary.hidden = enabled;
      if (!enabled) domainEditors.closeCodePicker();
    }
    dom.patronCodeCount.hidden = enabled;
    if (enabled) return;
    const { customized, pending } = domainEditors.codeOwnership();
    const message = dom.patronCodeMessage;
    const changed = state.baselineSnapshot.some(([id, value]) =>
      (id === dom.patronCodeEnabled.id && value !== enabled) ||
      (id === message.id && value !== message.value) ||
      (id === dom.patronCodeSelection.id && value !== dom.patronCodeSelection.value));
    const pendingScalar = state.scalarIntents.has('workflow.patronCodeEligibilityEnabled') ||
      state.scalarIntents.has('workflow.patronCodeEligibilityMessage');
    const configured = isSystem() ? clean(message.value) && 'Message configured'
      : (customized || hasRawOverride('workflow', 'patronCodeEligibilityMessage')) && 'Customized';
    const states = [
      !message.validity.valid && 'Check eligibility message',
      (pending || changed || pendingScalar) && 'Unsaved changes',
      configured
    ].filter(Boolean);
    dom.patronCodeState.textContent = states.length ? `· ${states.join(' · ')}` : '';
  }

  function applyTimeoutDependencies() {
    const outstandingEnabled = document.getElementById('outstanding-timeout-enabled').checked;
    const sendEmailEnabled = document.getElementById('outstanding-timeout-send-email').checked;
    const dependents = [
      ['outstanding-timeout-days', outstandingEnabled],
      ['outstanding-timeout-send-email', outstandingEnabled],
      ['outstanding-timeout-rejection-template-id', outstandingEnabled && sendEmailEnabled],
      ['hold-pickup-timeout-days', document.getElementById('hold-pickup-timeout-enabled').checked],
      ['pending-hold-timeout-days', document.getElementById('pending-hold-timeout-enabled').checked],
      ['additional-copy-timeout-days', document.getElementById('additional-copy-timeout-enabled').checked]
    ];
    for (const [id, ruleEnabled] of dependents) {
      const control = document.getElementById(id);
      // Native validation stops when the control is disabled.
      if (!ruleEnabled && control.type === 'number' && control.willValidate && !control.validity.valid) {
        const key = control.closest('[data-setting-key]').dataset.settingKey;
        const intent = 'workflow.' + key;
        if (state.scalarIntents.get(intent) !== 'reset') {
          writeControl(control, state.baselineSnapshot.find(([controlId]) => controlId === id)?.[1]);
          if (!isSystem()) {
            state.scalarIntents.delete(intent);
            state.scalarDisplays.set(id, control.value);
            refreshScalarStatus('workflow', key);
          }
        }
      }
      control.disabled = !ruleEnabled;
    }
    renderTimeoutEmail(outstandingEnabled, sendEmailEnabled);
  }

  function renderTimeoutEmail(enabled, sendEmail) {
    const details = dom.outstandingTimeoutEmail, summary = details.querySelector('summary');
    const fields = [...details.querySelectorAll('[data-setting-key]')];
    const pending = fields.map(field => {
      const control = fieldInput(field);
      if (!isSystem()) return state.scalarIntents.has(`workflow.${field.dataset.settingKey}`);
      const saved = state.baselineSnapshot.find(([id]) => id === control.id);
      return Boolean(saved && saved[1] !== controlValue(control));
    });
    const owned = fields.map(field => !isSystem() && hasRawOverride('workflow', field.dataset.settingKey));
    summary.querySelector('span').textContent = pending.includes(true) ? '· Unsaved changes'
      : owned.includes(true) ? '· Customized' : '';
    if (enabled || summary.hidden) details.open = enabled;
    summary.hidden = enabled;
    details.hidden = !enabled && !pending.includes(true) && !owned.includes(true);
    fields[1].hidden = !sendEmail && !pending[1] && !owned[1];
  }

  function commonAuthorsFocusTarget() {
    return !dom.commonAuthorsEnabled?.disabled ? dom.commonAuthorsEnabled : null;
  }

  function syncCommonAuthorsOptions(focusedBeforePopulate = false) {
    if (!dom.commonAuthorsEnabled || !dom.commonAuthorsOptions) return;
    const enabled = dom.commonAuthorsEnabled.checked;
    if (enabled) commonAuthorsReveal = null;
    const reveal = Boolean(commonAuthorsReveal);
    if (!enabled && !reveal && (focusedBeforePopulate || dom.commonAuthorsOptions.contains(document.activeElement))) {
      if (dom.form.inert || dom.form.hidden) {
        pendingCommonAuthorsFocus = true;
      } else {
        commonAuthorsFocusTarget()?.focus({ preventScroll: true });
      }
    }
    dom.commonAuthorsOptions.disabled = !enabled && !reveal;
    dom.commonAuthorsOptions.hidden = !enabled && !reveal;
    for (const control of commonAuthorsReadOnlyControls) control.inert = false;
    commonAuthorsReadOnlyControls.clear();
    // While the feature is off, allow only resets or correction of the invalid list.
    if (reveal) {
      for (const control of dom.commonAuthorsOptions.querySelectorAll('input, select, textarea, button:not(.settings-use-system)')) {
        if (commonAuthorsReveal === 'validation' && control.closest('#common-creators-editor')) continue;
        if (control.inert) continue;
        control.inert = true;
        commonAuthorsReadOnlyControls.add(control);
      }
    }
    if (enabled) pendingCommonAuthorsFocus = false;
  }

  function restoreCommonAuthorsFocus() {
    if (!pendingCommonAuthorsFocus || dom.form.inert || dom.form.hidden || !dom.commonAuthorsOptions.hidden) return;
    pendingCommonAuthorsFocus = false;
    commonAuthorsFocusTarget()?.focus({ preventScroll: true });
  }

  function inheritedScalar(section, key) {
    return (section === 'workflow' ? property(state.data?.systemValues?.workflowDefaults, key) : undefined) ??
      property(property(state.data?.systemValues, section), key) ??
      property(property(state.data?.stored?.configuredSystem, section), key);
  }

  function refreshScalarStatus(section, key) {
    const name = `${section}.${key}`;
    const intent = state.scalarIntents.get(name);
    for (const field of root.querySelectorAll(`[data-setting-section="${section}"][data-setting-key="${key}"]`)) {
      const comparisonOpen = field.querySelector('.settings-system-comparison')?.open;
      field.querySelector('.settings-inheritance')?.remove();
      const input = fieldInput(field);
      const fields = section === 'workflow' ? WORKFLOW_FIELDS : section === 'patron' ? PATRON_FIELDS : EMAIL_FIELDS;
      const kind = fields.find(item => item[0] === key)?.[2];
      const inherited = inheritedScalar(section, key);
      const normalize = value => kind === 'boolean' ? Boolean(value) : kind === 'number' ? value === null || value === undefined ? null : Number(value)
        : kind === 'message' ? (String(value ?? '').trim() ? String(value) : null)
        : typeof value === 'string' ? clean(value) : value ?? null;
      const comparison = kind === 'id' ? input.options[0].textContent : normalize(inherited);
      const value = readControl(input, kind);
      // Keep the sparse write intact. Even a non-null string can normalize to
      // inheritance on the server (for example U+0085).
      const pinned = intent === 'pin' && value !== null && (typeof value !== 'string' || hasTemplateText(value));
      // Disabling a timeout can also drop an invalid Days draft entirely.
      if (!intent || pinned) clearResetFeedback(name);
      // A cleared draft can still use the reset button to preview the inherited value.
      const owned = intent ? pinned : hasRawOverride(section, key);
      field.append(inheritanceStatus({ owned, canReset: owned || intent === 'pin',
        value, systemValue: comparison, pending: Boolean(intent), comparisonOpen,
        resetKey: name,
        matchesSystem: kind === 'id' ? value === normalize(inherited) : undefined,
        label: field.querySelector('label, span')?.textContent || key,
        onReset: () => {
          if (!state.data || isSystem() || dom.form.inert || state.awaitingReload || !field.isConnected) return;
          state.scalarIntents.set(name, 'reset');
          if (kind === 'id') setRejectionTemplateOptions(state.data, { outstandingTimeoutRejectionTemplateId: inheritedScalar(section, key) });
          for (const sibling of root.querySelectorAll(`[data-setting-section="${section}"][data-setting-key="${key}"]`)) {
            const control = fieldInput(sibling);
            writeControl(control, inheritedScalar(section, key));
            state.scalarDisplays.set(control.id, control.type === 'checkbox' ? control.checked : control.value);
          }
          refreshScalarStatus(section, key);
          applyTimeoutDependencies();
          syncCommonAuthorsOptions();
          patronPlaceholders.refresh(); suggestionLimitPlaceholders.refresh(); placeholders.refresh();
          draftChanged({ target: input, resetKey: name, resetLabel: field.querySelector('label, span')?.textContent || key });
          focusInheritancePreview(input, field.querySelector('.settings-inheritance'));
        } }));
    }
  }

  function configureScalar(field, section, key) {
    if (field.localName === 'label') {
      // Reset is a separate action, outside the field's label.
      const control = fieldInput(field);
      const title = field.querySelector('span');
      const container = node('div');
      for (const attribute of field.attributes) container.setAttribute(attribute.name, attribute.value);
      container.append(...field.childNodes);
      field.replaceWith(container);
      const label = node('label', { for: control.id });
      title.before(label);
      label.append(title);
      field = container;
    }
    const control = fieldInput(field);
    if (control) {
      control.disabled = false;
      state.scalarDisplays.set(control.id, control.type === 'checkbox' ? control.checked : control.value);
    }
    refreshScalarStatus(section, key);
  }

  function configureScopedFields() {
    const system = isSystem();
    syncProviderActions();
    dom.manageParticipation.textContent = system ? 'Manage library participation' : 'Open System participation settings';
    root.querySelector('#patron-embed-origins-field').hidden = !system;
    document.getElementById('email-clear-postmark-token').disabled = !system;
    for (const field of root.querySelectorAll('[data-setting-section][data-setting-key]')) {
      const section = field.dataset.settingSection;
      const key = field.dataset.settingKey;
      const input = fieldInput(field);
      const systemOnly = field.dataset.systemOnly === 'true';
      if (systemOnly) {
        if (input) input.disabled = !system;
        field.querySelector('.settings-inheritance')?.remove();
        continue;
      }
      if (!['workflow', 'patron', 'email', 'branding'].includes(section)) continue;
      if (system) {
        if (input) input.disabled = false;
        field.querySelector('.settings-inheritance')?.remove();
      } else {
        configureScalar(field, section, key);
      }
    }
    for (const fieldset of root.querySelectorAll('fieldset[data-system-only="true"]')) {
      fieldset.disabled = !system;
      fieldset.hidden = !system;
    }
    for (const editor of root.querySelectorAll('[data-settings-system-editor]')) editor.hidden = !system;
    for (const summary of root.querySelectorAll('[data-settings-library-summary]')) summary.hidden = system;
    for (const shortcut of root.querySelectorAll('[data-settings-system-shortcut]')) {
      shortcut.hidden = !system && state.staff?.role !== 'super_admin';
    }
    applyTimeoutDependencies();
  }

  function setScopedFields(section, fields) {
    for (const [key, id, kind] of fields) {
      writeControl(document.getElementById(id), property(section, key));
    }
  }

  function setSystemFields(system, origins) {
    for (const [key, id] of SYSTEM_FIELDS) writeControl(document.getElementById(id), property(system, key));
    document.getElementById('patron-embed-allowed-origins').value = origins.join('\n');
  }

  function setPolarisFields(polaris) {
    for (const [key, id] of POLARIS_FIELDS) writeControl(document.getElementById(id), property(polaris, key));
    const hasApiKey = property(polaris, 'hasApiKey') === true;
    const hasAdminPassword = property(polaris, 'hasAdminPassword') === true;
    document.getElementById('polaris-api-key').value = '';
    document.getElementById('polaris-api-key').placeholder = hasApiKey ? '********' : '';
    document.getElementById('polaris-admin-pass').value = '';
    document.getElementById('polaris-admin-pass').placeholder = hasAdminPassword ? '********' : '';
    document.getElementById('polaris-api-key-status').textContent = hasApiKey
      ? 'API key saved. Leave blank to keep the current key; enter a new key to replace it.'
      : 'No API key saved.';
    document.getElementById('polaris-admin-pass-status').textContent = hasAdminPassword
      ? 'System staff password saved. Leave blank to keep the current password; enter a new password to replace it.'
      : 'No system staff password saved.';
  }

  function renderPostmarkTokenStatus() {
    const clearSelected = dom.clearPostmarkToken.checked;
    dom.postmarkToken.placeholder = acceptedPostmarkToken && !clearSelected ? '********' : '';
    dom.postmarkTokenStatus.textContent = clearSelected
      ? acceptedPostmarkToken
        ? 'Postmark token removal is pending. Save settings to remove the stored token.'
        : 'Postmark token clear is selected. No token is currently stored; saving keeps it unconfigured.'
      : acceptedPostmarkToken
        ? 'A system Postmark token is stored. Leave blank to keep it; enter a new token to replace it.'
        : 'No system Postmark token is stored.';
  }

  function setSender(email) {
    writeControl(dom.senderAddress, property(email, 'fromAddress'));
    writeControl(dom.senderName, property(email, 'fromName'));
    savedSender = [dom.senderAddress.value, dom.senderName.value];
    renderSenderSummary();
    dom.postmarkToken.value = '';
    dom.clearPostmarkToken.checked = false;
  }

  function renderSenderSummary() {
    const [address, name] = [dom.senderAddress.value, dom.senderName.value];
    const dirty = address !== savedSender[0] || name !== savedSender[1] ||
      state.scalarIntents.has('email.fromAddress') || state.scalarIntents.has('email.fromName');
    const display = address
      ? name ? `${name} <${address}>` : address
      : name ? `${name} (no From email address)` : 'No sender configured';
    dom.senderSummary.textContent = `${dirty ? 'Unsaved sender draft' : 'Saved sender'}: ${display}`;
    markCustomized(dom.senderSummary, !isSystem() && state.data?.customizations?.selectedGroups?.includes('sender'));
  }

  function setCollections(data) {
    domainEditors.populate(data, isSystem());
  }

  function findTemplate(rows, key) {
    return rows.find(row => row.templateKey === key);
  }

  function setTemplates(data) {
    const rows = templateEffectiveRows(data, organizationId());
    const systemRows = templateRows(data).filter(row => Number(row.organizationId) === 1);
    state.baselineTemplates.clear();
    for (const [key, prefix, subjectId, bodyId] of TEMPLATE_FIELDS) {
      const effective = findTemplate(rows, key) || {};
      const inherited = findTemplate(systemRows, key) || {};
      writeControl(document.getElementById(subjectId), property(effective, 'subject'));
      writeControl(document.getElementById(bodyId), property(effective, 'body'));
      state.baselineTemplates.set(key, {
        // Native controls normalize line endings. Keep the raw values separate
        // from the displayed baseline used to detect System edits.
        effective, inherited,
        display: { subject: document.getElementById(subjectId).value, body: document.getElementById(bodyId).value }
      });
      const fieldset = root.querySelector(`[data-template-key="${key}"]`);
      document.getElementById(subjectId).disabled = false;
      document.getElementById(bodyId).disabled = false;
      for (const [role, id] of [['subject', subjectId], ['body', bodyId]]) {
        const control = document.getElementById(id);
        state.scalarDisplays.set(control.id, control.value);
        fieldset.querySelector(`[data-template-status="${role}"]`)?.remove();
        if (!isSystem()) refreshBuiltinTemplateStatus(key, role, control);
      }
    }

  }

  function refreshBuiltinTemplateStatus(key, role, control) {
    const fieldset = control.closest('[data-template-key]');
    const comparisonOpen = fieldset.querySelector(`[data-template-status="${role}"] .settings-system-comparison`)?.open;
    fieldset.querySelector(`[data-template-status="${role}"]`)?.remove();
    const source = state.baselineTemplates.get(key).inherited;
    const accepted = templateRows(state.data).find(row => Number(row.organizationId) === organizationId() && !row.isCustom &&
      String(row.sourceTemplateId) === String(source?.id));
    const intent = state.templateIntents.get(`${key}.${role}`);
    const inheritedControl = control.cloneNode(false);
    inheritedControl.value = source?.[role] ?? '';
    const resetKey = `template:${key}:${role}`;
    const status = inheritanceStatus({ owned: intent ? intent === 'pin' : accepted?.[role] !== null && accepted?.[role] !== undefined,
      value: control.value, systemValue: inheritedControl.value, comparisonOpen,
      resetKey, resetLabel: role === 'body' ? 'Message body' : 'Subject',
      pending: Boolean(intent), label: `${key} ${role}`, onReset: () => {
        if (dom.form.inert || state.awaitingReload || !control.isConnected) return;
        state.templateIntents.set(`${key}.${role}`, 'reset');
        control.value = source?.[role] ?? '';
        state.scalarDisplays.set(control.id, control.value);
        refreshBuiltinTemplateStatus(key, role, control);
        placeholders.refresh();
        draftChanged({ target: control, resetKey, resetLabel: `${fieldset.querySelector('legend')?.textContent || key} ${role}` });
        control.focus();
      } });
    status.dataset.templateStatus = role;
    const wrapper = control.closest('.settings-template-field');
    if (wrapper) wrapper.append(status);
    else control.parentElement.after(status);
  }

  function setRejectionTemplateOptions(data, workflow) {
    const select = document.getElementById('outstanding-timeout-rejection-template-id');
    if (!select) return;
    const selected = clean(property(workflow, 'outstandingTimeoutRejectionTemplateId'));
    const inherited = isSystem() ? null : clean(inheritedScalar('workflow', 'outstandingTimeoutRejectionTemplateId'));
    // Only after inheritance can EmailSubject or EmailBodyText turn an explicit value blank.
    const usable = templateEffectiveRows(data, organizationId()).filter(({ enabled, subject, body }) =>
      enabled !== false && typeof subject === 'string' && typeof body === 'string' &&
      hasTemplateText(subject.replace(/\p{Control}/gu, '')) && hasTemplateText(body.replaceAll('\\n', '\n')));
    const useDefault = 'Use default Rejected template';
    const suppressed = 'Default Rejected template unavailable — No email will be sent';
    const useSystem = 'Use system selection';
    const fallback = usable.some(row => !row.isCustom && row.templateKey === 'rejected') ? useDefault : suppressed;
    const unavailable = id => `Unavailable rejection template (${id}) — ${fallback}`;
    const options = [];
    for (const row of usable) {
      if (!/^rejection:/i.test(row.templateKey) || !row.id) continue;
      // Preserve saved override references. Labels use the stable source ID just like the editor.
      const source = clean(row.id), override = clean(row.overrideId);
      const value = selected && selected === override ? selected : source;
      options.push({ value, inherited: inherited && (inherited === source || inherited === override),
        name: clean(row.displayName?.replace(/\u0085/g, ' ')) || row.templateKey,
        subject: row.subject.replace(/\u0085/g, ' '), identity: `Template ${source}` });
    }
    if (selected && !options.some(option => option.value === selected)) {
      options.push({ value: selected, name: unavailable(selected), disabled: true });
    }
    // Reserve both outcomes even when the first option is the System action.
    const reserved = [{ name: useDefault }, { name: suppressed }, { name: useSystem }];
    const index = options.findIndex(option => option.inherited);
    if (inherited && index < 0 && inherited !== selected) reserved.push({ name: unavailable(inherited) });
    const systemAction = labels => `${useSystem} — ${labels[index] ?? unavailable(inherited)}`;
    const suffixes = templateLabelSuffixes([...options, ...reserved], inherited && systemAction);
    const labels = options.map(({ name }, i) => name + suffixes[i]);
    select.replaceChildren(node('option', { value: '', text: inherited ? systemAction(labels) : fallback }),
      ...options.map(({ value, disabled }, i) => node('option', { value, text: labels[i], disabled })));
    select.value = selected || '';
  }

  function renderOrganizations() {
    dom.organizations.replaceChildren();
    const label = organization => `${organization.name}${organization.abbreviation ? ` (${organization.abbreviation})` : ''}`;
    const libraries = byDisplayLabel(state.organizations.filter(isLibraryOrganization), label);
    const activeCount = libraries.filter(organization => organization.isActive).length;
    root.querySelector('#settings-participation-count').textContent =
      `${activeCount} of ${libraries.length} libraries active`;
    const systemSummary = libraries.length
      ? `${activeCount} of ${libraries.length} synchronized libraries active in ASAP; ${libraries.length - activeCount} inactive.`
      : 'No eligible libraries are synchronized. Sync organizations in Polaris to load library participation.';
    const libraryActive = state.data?.organization?.active;
    const librarySummary = typeof libraryActive === 'boolean'
      ? `This library is ${libraryActive ? 'active' : 'inactive'} in ASAP.`
      : 'Library participation status is unavailable.';
    root.querySelector('#polaris-library-participation').textContent = librarySummary;
    dom.organizationStatus.textContent = isSystem() ? systemSummary
      : `${librarySummary} Participation is managed at System level.`;
    for (const organization of libraries) {
      const active = organization.isActive;
      const status = node('span', { text: active ? 'Active' : 'Inactive' });
      const item = node('li', { className: 'settings-list-row', 'data-organization-id': organization.id }, [
        node('span', { className: 'settings-organization-name', text: label(organization) })
      ]);
      if (state.staff?.role === 'super_admin') {
        status.setAttribute('aria-hidden', 'true');
        const action = node('button', {
          type: 'button', role: 'switch', 'aria-checked': active, className: 'settings-participation-toggle',
          'aria-label': `ASAP participation for ${label(organization)}`
        }, [status, node('span', { className: 'settings-participation-track', 'aria-hidden': 'true' })]);
        listen(action, 'click', () => setOrganizationActive(organization, !active, action));
        item.append(action);
      } else {
        item.append(status);
      }
      dom.organizations.append(item);
    }
    if (!libraries.length) {
      dom.organizations.append(node('li', { className: 'settings-empty', text: 'No eligible library organizations are synchronized.' }));
    }
  }

  function populateStaffCreateControls(fresh = false) {
    if (!dom.staffRole || !dom.staffOrganization) return;
    replaceSelectOptions(dom.staffRole, roleChoices(), fresh ? 'staff' : dom.staffRole.value, 'Select a role');
    let selected = dom.staffOrganization.value;
    if (fresh) {
      const libraries = organizationChoices('staff');
      selected = libraries.find(item => item.value === scopedStaffOrganizationId())?.value || libraries[0]?.value || '';
    }
    populateStaffLibrary(dom.staffRole, dom.staffOrganization, null, selected);
  }

  function staffUserDisplay(user) {
    return clean(property(user, 'displayName')) ||
      clean(property(user, 'userPrincipalName')) ||
      `Staff ${stringValue(property(user, 'id')) || '?'}`;
  }

  function staffUserOrganizationName(user) {
    const id = clean(property(user, 'organizationId'));
    const organization = state.organizations.find(item => String(item.id) === String(id));
    return organization?.name || (id === '1' ? 'System level' : `Library ${id || '?'}`);
  }

  // DisplayName is unstructured: use its final nonempty component, then the
  // complete name/email/opaque ID. This is a sort convention, not a name parser.
  function staffRosterOrder(first, second) {
    const key = user => {
      const name = clean(property(user, 'displayName')) || '';
      const email = clean(property(user, 'userPrincipalName')) || '';
      return [name.split(/\s+/).at(-1) || email, name || email, email, stringValue(property(user, 'id'))];
    };
    const activeOrder = Number(property(first, 'active') === false) - Number(property(second, 'active') === false);
    if (activeOrder) return activeOrder;
    const firstKey = key(first), secondKey = key(second);
    for (let index = 0; index < firstKey.length; index += 1) {
      const order = firstKey[index].localeCompare(secondKey[index], 'en', { sensitivity: 'base' }) ||
        firstKey[index].localeCompare(secondKey[index], 'en', { sensitivity: 'variant' });
      if (order) return order;
    }
    return 0;
  }

  function setStaffCreateOpen(open, focus = false) {
    if (!open) retireStaffFeedback(dom.staffEmail, dom.staffRole, dom.staffOrganization);
    dom.staffCreateForm.hidden = !open;
    dom.staffCreateForm.disabled = !open || state.activePanel !== 'staff';
    dom.staffCreateToggle.setAttribute('aria-expanded', String(open));
    if (focus) (open ? dom.staffEmail : dom.staffCreateToggle).focus();
  }

  function createStaffRow(user) {
    const id = stringValue(property(user, 'id'));
    const row = node('article', { className: 'settings-staff-row', 'data-staff-id': id });
    const name = node('strong'), emailLabel = node('span', { className: 'settings-staff-email' });
    const unsaved = node('span', { className: 'settings-staff-unsaved', text: 'Unsaved changes' });
    const roleLabelNode = node('span', { className: 'settings-staff-role' });
    const libraryLabel = node('span', { className: 'settings-staff-library' });
    const status = node('span');
    const summary = node('button', { type: 'button', className: 'settings-staff-summary settings-staff-columns',
      'aria-expanded': 'false', 'aria-controls': `staff-editor-${id}` }, [
      node('span', { className: 'settings-staff-heading' }, [name, emailLabel, unsaved]),
      roleLabelNode, libraryLabel, status,
      node('span', { className: 'settings-staff-chevron', 'aria-hidden': 'true', text: '⌄' })
    ]);
    const editor = node('fieldset', { className: 'settings-staff-editor', id: `staff-editor-${id}`, 'aria-label': 'Staff editor' });
    editor.hidden = true;
    editor.disabled = true;
    const email = node('input', { type: 'email', maxlength: '320', 'aria-describedby': `staff-email-help-${id}` });
    const displayName = node('input', { type: 'text', maxlength: '256' });
    const role = node('select'), organization = node('select');
    const controls = [email, displayName, role, organization];
    const cancel = node('button', { type: 'button', className: 'secondary-button', text: 'Cancel' });
    const save = node('button', { type: 'button', className: 'primary-button', text: 'Save changes' });
    const lifecycle = node('button', { type: 'button' });
    const notice = node('p', { className: 'settings-result', role: 'status', 'aria-live': 'polite' });
    const syncHelp = node('p', { className: 'settings-staff-sync-help',
      text: 'Save changes to also use this email for primary notifications.' });
    const cleanup = node('p', { className: 'settings-cleanup-result' });
    const field = (label, input, help = null) => node('label', { className: 'settings-field' },
      [node('span', { text: label }), input, help]);
    editor.append(node('h4', { text: 'Profile' }), node('div', { className: 'settings-staff-controls' }, [
      field('Email address', email, node('small', { id: `staff-email-help-${id}`, text: 'Used for sign-in and notifications.' })),
      field('Display name', displayName), field('Role', role), field('Library', organization)
    ]), syncHelp, node('div', { className: 'settings-staff-footer' }, [lifecycle,
      node('div', { className: 'settings-staff-actions' }, [cancel, save])]), notice, cleanup);
    row.append(summary, editor);
    const record = { id, row, summary, user, version: '', baseline: [], conflict: false,
      dirty: () => controls.some((control, index) => control.value !== record.baseline[index]),
      recovery() {
        if (record.unavailable) return 'For accounts no longer in the current roster, use Cancel to discard only that account’s draft.';
        if (record.conflict) return 'For staff accounts changed elsewhere, use Cancel to load the saved values.';
        return staffCorrection(email, role, organization);
      },
      sync() {
        const dirty = record.dirty();
        const showDraftBadge = dirty && unsaved.hidden;
        const hidden = property(record.user, 'active') === false && !dom.staffShowInactive.checked;
        const returnToFilter = hidden && row.contains(document.activeElement);
        if (hidden) retireStaffFeedback(email, role, organization);
        row.hidden = hidden;
        editor.disabled = editor.hidden || row.hidden || state.activePanel !== 'staff';
        unsaved.hidden = !dirty;
        syncHelp.hidden = record.conflict || clean(property(record.user, 'userPrincipalName')) === clean(property(record.user, 'notificationEmail'));
        save.disabled = (!dirty && syncHelp.hidden) || record.conflict || state.awaitingReload || Boolean(state.pendingMutation);
        lifecycle.disabled = record.conflict;
        cancel.disabled = !dirty && !record.conflict;
        if (record.conflict) {
          const message = record.unavailable
            ? 'This account is no longer in the current roster. ' + (dirty
              ? 'Your draft is retained. Cancel to discard this draft.' : 'Cancel to remove this editor.')
            : 'Saved values changed elsewhere. ' + (dirty ? 'Your draft is retained. ' : '') +
              'Cancel to load the saved values before editing again.';
          if (notice.textContent !== message) notice.textContent = message;
        }
        if (returnToFilter) dom.staffShowInactive.focus();
        else if (showDraftBadge && editor.contains(document.activeElement)) queueStaffReveal(document.activeElement);
      },
      retireFeedback() { retireStaffFeedback(email, role, organization, record.draft, record); },
      refreshLibrary() { populateStaffLibrary(role, organization, record.user); },
      enterConflict() {
        // A retained conflict requires draft recovery. Editing a field cannot resolve it.
        retireStaffFeedback(email, role, organization);
        record.conflict = true;
      },
      reset({ preserveValidation = false } = {}) {
        if (!preserveValidation) record.retireFeedback();
        email.value = property(record.user, 'userPrincipalName') || '';
        if (clean(email.value)) retireStaffFeedback(email);
        displayName.value = property(record.user, 'displayName') || '';
        replaceSelectOptions(role, roleChoices(), record.user.role, 'Select a role');
        previousLibraries.delete(organization);
        populateStaffLibrary(role, organization, record.user, String(record.user.organizationId));
        record.version = stringValue(property(record.user, 'version'));
        record.baseline = controls.map(control => control.value);
        record.conflict = false;
        notice.textContent = '';
        record.sync();
      },
      accept(next, discard = false, validationAtReadStart) {
        const dirty = record.dirty();
        record.unavailable = false;
        record.user = next;
        const active = property(next, 'active') !== false;
        row.classList.toggle('inactive', !active);
        name.textContent = staffUserDisplay(next);
        emailLabel.textContent = stringValue(property(next, 'userPrincipalName'));
        roleLabelNode.textContent = roleLabel(property(next, 'role'));
        libraryLabel.textContent = staffUserOrganizationName(next);
        status.textContent = active ? 'Active' : 'Inactive';
        status.className = `status-badge${active ? '' : ' blocked'}`;
        lifecycle.textContent = active ? 'Deactivate' : 'Reactivate';
        lifecycle.className = active ? 'danger-button' : 'secondary-button';
        for (const [input, label] of [[email, 'Email address'], [displayName, 'Display name'], [role, 'Role'], [organization, 'Library']]) {
          input.setAttribute('aria-label', `${label} for ${staffUserDisplay(next)}`);
        }
        if (!dirty || discard) {
          if (discard || record.version !== stringValue(property(next, 'version'))) {
            retireStaffFeedback(record.draft, record);
          }
          record.reset({ preserveValidation: true });
          for (const control of controls) retireReplacedValidation(control, validationAtReadStart);
        } else if (record.version !== stringValue(property(next, 'version'))) {
          record.enterConflict();
        } else if (record.conflict) {
          // The retained draft is based on the returned version. Keep its original baseline.
          record.conflict = false;
          notice.textContent = '';
        }
        cleanup.hidden = state.lastStaffCleanup?.staffId !== id;
        cleanup.textContent = cleanup.hidden ? '' : cleanupSummary(state.lastStaffCleanup.cleanup);
        record.sync();
      },
      unavailable: false,
      markUnavailable() {
        cleanup.hidden = true;
        cleanup.textContent = '';
        record.unavailable = true;
        record.enterConflict();
        record.sync();
      }
    };
    const setOpen = open => {
      if (!open) retireStaffFeedback(email, role, organization);
      const returnToSummary = !open && editor.contains(document.activeElement);
      editor.hidden = !open;
      summary.setAttribute('aria-expanded', String(open));
      record.sync();
      if (returnToSummary) summary.focus();
    };
    listen(summary, 'click', () => setOpen(editor.hidden));
    listen(editor, 'keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation(); setOpen(false);
    });
    listen(role, 'change', () => {
      record.refreshLibrary();
      record.sync();
    });
    listen(organization, 'change', () => retireCorrectedStaffSelection(role, organization));
    listen(cancel, 'click', () => {
      if (record.unavailable) {
        const hadFocus = row.contains(document.activeElement);
        record.retireFeedback();
        drafts.release(record.draft); staffDrafts.delete(record.draft); rosterDrafts.delete(record.draft);
        staffRows.delete(id); row.remove();
        drafts.touch(); updateDirtyState();
        restoreRosterFocus(hadFocus);
        setStaffStatus('Draft discarded. The account is no longer in the current roster.', '', 'discard');
        return;
      }
      record.reset(); drafts.touch(); updateDirtyState();
      notice.textContent = 'Unsaved edits discarded.';
      email.focus();
    });
    const values = () => ({ email: clean(email.value), displayName: clean(displayName.value),
      role: role.value, organizationId: role.value === 'super_admin' ? 1 : Number(organization.value) });
    listen(save, 'click', () => {
      if (record.conflict || !validateStaffValues(email, role, organization)) return;
      void updateStaffUser(id, record.version, values(), record.draft);
    });
    listen(lifecycle, 'click', () => changeStaffAccess(record));
    record.reset();
    // The baseline changes only after this account's accepted save/cancel/reload.
    const ownerContext = captureSettingsContext();
    record.draft = drafts.register({ root: row, kind: 'staff editor', isDirty: () =>
      row.isConnected && state.staff !== null && (!state.awaitingReloadMutation ||
        state.awaitingReloadMutation.preserves?.includes(record.draft)) && record.dirty(), metadata: () => {
      const position = [...dom.staffUsers.children].indexOf(row) + 1;
      const scope = scopedStaffOrganizationId();
      const unavailable = !isSettingsContextCurrent(ownerContext) || staffRows.get(id) !== record ||
        !dom.staffUsers.contains(row) ||
        scope && String(property(record.user, 'organizationId')) !== scope;
      return [{ key: 'editor', panel: 'staff', label: `Staff-account edits (roster row ${position})`,
        unavailable: unavailable ? 'This staff draft is no longer available in the current Settings context. Review current access and explicitly reload Settings before retrying.' : null,
        recovery: record.recovery(),
        reveal() {
          if (unavailable || !drafts.owns(record.draft)) return null;
          if (property(record.user, 'active') === false) {
            dom.staffShowInactive.checked = true;
            updateStaffVisibility();
          }
          setOpen(true);
          return record.unavailable ? cancel : email;
        } }];
    } });
    staffDrafts.set(record.draft, { root: row, recovery: record.recovery,
      preserves: () => preservedStaffDrafts(id, values(), record.draft),
      dirty: () => row.isConnected && (!state.awaitingReloadMutation ||
        state.awaitingReloadMutation.preserves?.includes(record.draft)) && record.dirty() });
    rosterDrafts.add(record.draft);
    record.accept(user, true);
    if (returningStaffEditors.has(id)) setOpen(true);
    return record;
  }

  function renderStaffUsers({ discard = false, validationAtReadStart } = {}) {
    if (!dom.staffUsers) return;
    const focused = dom.staffUsers.contains(document.activeElement) ? document.activeElement : null;
    const ids = new Set(state.staffUsers.map(user => stringValue(property(user, 'id'))));
    for (const [id, record] of staffRows) {
      if (ids.has(id) && drafts.owns(record.draft)) continue;
      if (!discard && record.dirty()) {
        record.markUnavailable();
        continue;
      }
      record.retireFeedback();
      drafts.release(record.draft); staffDrafts.delete(record.draft); rosterDrafts.delete(record.draft);
      record.row.remove(); staffRows.delete(id);
    }
    if (staffCreateDraft) populateStaffCreateControls();
    else resetStaffCreateDraft();
    for (const user of [...state.staffUsers].sort(staffRosterOrder)) {
      const id = stringValue(property(user, 'id'));
      // Explicit discard/reload replaces a retired owner above. A preserving
      // refresh cannot grant a reinserted former row fresh editing authority.
      if (staffRows.has(id) && !drafts.owns(staffRows.get(id).draft)) continue;
      const record = staffRows.get(id) || createStaffRow(user);
      staffRows.set(id, record);
      record.accept(user, discard, validationAtReadStart);
    }
    const ordered = [...staffRows.values()].sort((first, second) => staffRosterOrder(first.user, second.user));
    ordered.forEach((record, index) => {
      if (dom.staffUsers.children[index] !== record.row) dom.staffUsers.insertBefore(record.row, dom.staffUsers.children[index] || null);
    });
    updateStaffVisibility();
    if (focused && (document.activeElement === document.body || document.activeElement === focused)) {
      const target = !focused.isConnected ? dom.staffRefresh
        : focused.matches(':disabled') || focused.closest('[hidden]')
          ? focused.closest('[data-staff-id]')?.querySelector('.settings-staff-summary') : focused;
      if (target && target !== document.activeElement) target.focus({ preventScroll: true });
    }
  }

  function updateStaffVisibility() {
    for (const record of staffRows.values()) record.sync();
    const libraryId = scopedStaffOrganizationId();
    const singleLibrary = state.organizations.some(row => String(row.id) === libraryId && isLibraryOrganization(row)) &&
      [...staffRows.values()].every(({ user }) => user.role !== 'super_admin' && String(user.organizationId) === libraryId);
    dom.staffUsers.closest('.settings-staff-roster').classList.toggle('single-library', singleLibrary);
    const active = state.staffUsers.filter(user => property(user, 'active') !== false).length;
    const inactive = state.staffUsers.length - active;
    dom.staffCounts.textContent = state.staffAccessLoaded
      ? `${active} active ${active === 1 ? 'account' : 'accounts'} · ${inactive} inactive ${dom.staffShowInactive.checked
        ? `${inactive === 1 ? 'account' : 'accounts'} shown` : 'hidden'}` : '';
    dom.staffUsers.querySelector('.settings-empty')?.remove();
    if (state.staffAccessLoaded && state.staffUsers.length > 0 && (active > 0 || dom.staffShowInactive.checked)) return;
    const message = !state.staffAccessLoaded ? 'Open or refresh the roster to load staff users.'
      : state.staffUsers.length === 0 ? `No staff users found for ${scopedStaffLabel()}.`
      : `No active staff accounts for ${scopedStaffLabel()}. Select Show inactive accounts to view ${inactive === 1 ? 'the inactive account' : 'inactive accounts'}.`;
    dom.staffUsers.append(node('p', { className: 'settings-empty', text: message }));
  }

  function markCustomized(heading, customized) {
    if (!heading) return;
    heading.querySelector(':scope > .settings-customized')?.remove();
    if (customized) heading.append(node('span', { className: 'settings-customized', text: ' · Customized' }));
  }

  function resetControl(target) {
    if (target === dom.clearLogo) return state.scalarIntents.has(LOGO_RESET_KEY) ? null : target;
    return target?.querySelector('.settings-use-system');
  }

  function renderSavedCustomizations() {
    const summary = isSystem() ? null : state.data?.customizations;
    const groups = new Set(summary?.selectedGroups);
    const customizedTemplateIds = new Set(summary?.selectedTemplateIds);
    const rows = templateRows(state.data);
    const customizedTemplates = rows.filter(row => customizedTemplateIds.has(String(row.id)));
    const byId = new Map(customizedTemplates.map(row => [String(row.id), row]));
    const bySource = new Map(customizedTemplates.filter(row => !row.isCustom)
      .map(row => [String(row.sourceTemplateId), row]));
    const sourceIds = new Map(rows.filter(row => Number(row.organizationId) === 1)
      .map(row => [row.templateKey, String(row.id)]));
    let additionalCustomized = false;
    const templateEditors = root.querySelectorAll('fieldset.settings-template, .settings-template-row');
    for (const editor of templateEditors) {
      const builtin = editor.matches('fieldset');
      const accepted = builtin ? bySource.get(sourceIds.get(editor.dataset.templateKey)) : byId.get(editor.dataset.templateId);
      markCustomized(editor.querySelector('.settings-template-title'), Boolean(accepted && !accepted.isCustom));
      if (!builtin && accepted) additionalCustomized = true;
      const admin = editor.querySelector('.settings-template-admin');
      admin?.querySelector('.settings-template-ownership')?.remove();
      const ownership = builtin && accepted ? [
          accepted.displayName ? `Library display name: ${accepted.displayName}` : '',
          accepted.enabled === false ? 'Library visibility: Hidden' : ''
        ].filter(Boolean).join(' · ') : '';
      if (ownership) admin?.append(node('span', { className: 'settings-customized settings-template-ownership', text: ownership }));
    }
    if (additionalCustomized) groups.add('additionalTemplates');
    for (const heading of root.querySelectorAll('[data-settings-group]')) {
      markCustomized(heading, groups.has(heading.dataset.settingsGroup));
    }
    for (const heading of root.querySelectorAll('[data-settings-owned-group]')) {
      const fieldset = heading.closest('.settings-fieldset');
      const ownedCustomFieldRules = heading.id === 'format-rules-heading' && state.data?.stored?.formatRules?.length;
      markCustomized(heading, Boolean(state.data && !isSystem() &&
        (ownedCustomFieldRules || fieldset.querySelector('.settings-use-system, .settings-owned-item'))));
    }

    delete dom.clearLogo.dataset.settingsResetKey;
    if (groups.has('branding') && hasSavedLibraryLogo()) {
      dom.clearLogo.dataset.settingsResetKey = LOGO_RESET_KEY;
      dom.clearLogo.dataset.settingsResetLabel = 'Logo image';
    }
    // Snapshot the existing controls while the form still represents saved values.
    savedResetEntries.clear();
    for (const target of dom.form.querySelectorAll('[data-settings-reset-key]')) {
      const { settingsResetKey: key, settingsResetLabel: label } = target.dataset;
      if (!resetControl(target) || savedResetEntries.has(key)) continue;
      const legend = target.closest('.settings-fieldset')?.querySelector(':scope > legend');
      const heading = target.closest('.settings-template, .settings-template-row')?.querySelector('.settings-template-title') ||
        legend?.querySelector('[data-settings-owned-group]') || legend;
      if (!heading?.querySelector(':scope > .settings-customized')) continue;
      const panel = target.closest('[data-settings-panel-content]').dataset.settingsPanelContent;
      const qualifier = heading.querySelector('[data-template-name-qualifier]')?.textContent || '';
      savedResetEntries.set(key, { panel, label: `${heading.firstChild.textContent.trim()}${qualifier} → ${label}` });
    }
  }

  function canChooseReset() {
    return !isSystem() && String(state.data?.orgId) === state.scope && state.staff?.active !== false &&
      ['admin', 'super_admin'].includes(state.staff?.role) &&
      !state.conflict && !state.loading && !state.awaitingReload && !state.outcomeUncertain && !state.pendingMutation;
  }

  function canResetAll() {
    return !isSystem() && Boolean(state.data) && !state.conflict && !state.loading && !state.awaitingReload && !state.pendingMutation;
  }

  function restoreResetFocus() {
    if (state.visible) (dom.resetTrigger.hidden || dom.resetTrigger.disabled || dom.form.inert ? dom.refresh : dom.resetTrigger).focus();
  }

  function closeResetActions(restoreFocus = false) {
    if (!dom.resetActions.open) return;
    dom.resetActions.close();
    if (restoreFocus) restoreResetFocus();
  }

  function closeResetChooser(restoreFocus = false) {
    resetChooserOwner = null;
    if (dom.resetChooser.open) dom.resetChooser.close();
    dom.resetChoices.replaceChildren();
    if (restoreFocus) restoreResetFocus();
  }

  function currentResetTargets() {
    const targets = new Map();
    for (const target of dom.form.querySelectorAll('[data-settings-reset-key]')) {
      const key = target.dataset.settingsResetKey;
      if (!targets.has(key)) targets.set(key, target);
    }
    return targets;
  }

  function openResetChooser() {
    if (!state.visible || !canChooseReset() || dom.form.inert || dom.resetChooser.open) return;
    dom.resetChoices.replaceChildren();
    const targets = currentResetTargets();
    for (const [panel, label] of settingsPanelLabels) {
      const entries = [...savedResetEntries].filter(([, entry]) => entry.panel === panel);
      if (!entries.length) continue;
      const list = node('ul', { role: 'list' });
      for (const [key, entry] of entries) {
        const target = targets.get(key);
        const pending = target && !resetControl(target);
        list.append(node('li', {}, [node('button', {
          type: 'button', className: 'secondary-button', 'data-reset-choice': key,
          text: entry.label + (pending ? ' (reset pending)' : '')
        })]));
      }
      dom.resetChoices.append(node('h3', { text: label }), list);
    }
    if (!savedResetEntries.size) dom.resetChoices.append(node('p', { text: 'This library has no saved individual overrides to reset.' }));
    resetChooserOwner = { context: captureSettingsContext(), data: state.data, panel: state.activePanel };
    dom.resetChooser.showModal();
    dom.closeResetChooser.focus();
  }

  function focusSettingControl(target) {
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
  }

  function revealSavedReset(key) {
    const owner = resetChooserOwner, entry = savedResetEntries.get(key);
    if (!owner || !entry || !dom.resetChooser.open || !canChooseReset() || !state.visible ||
        !isSettingsContextCurrent(owner.context) || owner.data !== state.data || owner.panel !== state.activePanel) return;
    const status = currentResetTargets().get(key);
    if (!status) {
      closeResetChooser(true);
      announce('This editor is unavailable in the current draft.', 'warning');
      return;
    }
    closeResetChooser();
    if (entry.panel !== state.activePanel && !activatePanel(entry.panel, true)) {
      restoreResetFocus();
      return;
    }
    openSettingEditor(status);
    if (dom.commonAuthorsOptions.hidden && dom.commonAuthorsOptions.contains(status)) {
      commonAuthorsReveal = 'reset';
      syncCommonAuthorsOptions();
    }
    const hiddenRule = status.closest('.settings-inheritance-field[hidden]');
    if (hiddenRule?.querySelector('[data-rule-property="message"]')) hiddenRule.hidden = false;
    if (dom.outstandingTimeoutEmail.contains(status)) dom.outstandingTimeoutEmail.open = true;
    const button = resetControl(status);
    const target = button || (status === dom.clearLogo ? dom.brandingStatus : status);
    if (!button) target.tabIndex = -1;
    focusSettingControl(target);
    const clear = announce(button ? `Showing ${entry.label} in ${settingsPanelLabels.get(entry.panel)}.`
      : `${entry.label}: the reset is already pending. Save settings to apply it.`);
    pendingResetReveal = !button && typeof clear === 'function' ? { key, clear } : null;
  }

  function populate(data, { preservePatronCodeFocus = false, preserveCommonAuthorsFocus = false,
    preserveStaffDrafts = false, validationAtReadStart } = {}) {
    clearResetFeedback();
    clearSettingsValidation();
    const codeSummary = dom.patronCodeConfiguration.querySelector('summary');
    const codeFocus = document.activeElement;
    const keepPatronCodeOpen = preservePatronCodeFocus && dom.patronCodeConfiguration.open &&
      codeFocus !== codeSummary && dom.patronCodeConfiguration.contains(codeFocus);
    const commonAuthorsOptionsHadFocus = preserveCommonAuthorsFocus && dom.commonAuthorsOptions?.contains(document.activeElement);
    pendingCommonAuthorsFocus = false;
    commonAuthorsReveal = null;
    clearPolarisFeedback();
    releaseLogoDraft();
    dom.logo.value = '';
    dom.discardLogoDraft.hidden = true;
    dom.brandingStatus.textContent = '';
    state.data = data;
    state.scalarIntents.clear(); state.templateIntents.clear(); state.scalarDisplays.clear();
    state.scope = String(data.orgId || state.scope);
    const stored = object(data.stored);
    const configuredSystem = object(stored.configuredSystem);
    const libraryOverride = object(stored.libraryOverride);
    const systemSettings = object(stored.systemSettings);
    const effective = object(data.effective);
    const effectivePatron = object(data.ui_text || effective);
    const systemWorkflow = { ...mergeConfigured(configuredSystem.workflow, null), ...data.systemValues?.workflow,
      ...data.systemValues?.workflowDefaults };
    const workflow = isSystem()
      ? systemWorkflow
      : mergeConfigured(systemWorkflow, libraryOverride.workflow, data.workflow);
    state.savedRejectionTemplateId = stringValue(property(workflow, 'outstandingTimeoutRejectionTemplateId'));
    const systemPatron = data.systemValues?.patron || mergeConfigured(configuredSystem.patron, null, effectivePatron);
    const patron = isSystem()
      ? systemPatron
      : mergeConfigured(systemPatron, libraryOverride.patron, effectivePatron);
    const email = isSystem()
      ? mergeConfigured(configuredSystem.email, null, data.emails)
      : mergeConfigured(configuredSystem.email, libraryOverride.email, data.emails);

    dom.version.value = data.version || '';
    setSystemFields(systemSettings, property(stored, 'origins'));
    renderCurrentStaffUrlSuggestion();
    const polaris = configuredSystem.polaris || stored.polaris;
    setPolarisFields(polaris);
    for (const [key, id, kind] of WORKFLOW_FIELDS) writeControl(document.getElementById(id), property(workflow, key));
    dom.patronCodeConfiguration.open = dom.patronCodeEnabled.checked || keepPatronCodeOpen;
    renderScopeHelp();
    renderCrossLibraryHelp();
    renderPromotionToms(data.promotionToms, systemWorkflow.excludedPromotionToms);
    setScopedFields(patron, PATRON_FIELDS);
    setSender(email);
    acceptedPostmarkToken = property(configuredSystem.email, 'hasPostmarkToken') === true;
    renderPostmarkTokenStatus();
    setCollections(data);
    renderPublicLinks(data);
    renderOverview(data, systemSettings, polaris);
    writeControl(document.getElementById('branding-alt'), property(effective, 'logoAltText'));
    setTemplates(data);
    placeholders.populate(data.templatePlaceholders, data.staffTemplateDefinitions);
    setRejectionTemplateOptions(data, workflow);

    dom.outstandingTimeoutEmail.open = false;
    configureScopedFields();
    syncCommonAuthorsOptions(commonAuthorsOptionsHadFocus);
    patronPlaceholders.refresh();
    suggestionLimitPlaceholders.refresh();
    dom.saveScope.textContent = isSystem() ? 'System level' :
      isNonemptyString(data.organization.name) ? data.organization.name : `Library ${state.scope}`;
    dom.libraryScope.textContent = dom.saveScope.textContent;
    dom.libraryScope.hidden = isSystem() || state.staff?.role === 'super_admin';
    dom.clearLogo.textContent = isSystem() ? 'Clear system image' : 'Clear image (use inherited image)';
    renderSavedCustomizations();
    updateScopeOptionLabels();
    renderBrandingPreview();
    renderOrganizations();
    // Only the verified roster may consume a staff draft during recovery.
    if (preserveStaffDrafts) {
      refreshStaffLibraries();
    } else {
      resetStaffCreateDraft(validationAtReadStart);
      renderStaffUsers({ discard: true, validationAtReadStart });
    }
    dom.scope.value = state.scope;
    state.baselineSnapshot = snapshotForm(dom.form);
    renderTimeoutEmail(document.getElementById('outstanding-timeout-enabled').checked,
      document.getElementById('outstanding-timeout-send-email').checked);
    state.baselineOwnership = ownershipSnapshot();
    drafts.syncControlValues(settingsDraft);
    updateDirtyState(keepPatronCodeOpen);
    const focus = document.activeElement;
    if (keepPatronCodeOpen && (focus === document.body || focus === codeFocus &&
        (codeFocus.matches(':disabled') || codeFocus.closest('[hidden], [inert]') || codeFocus.checkVisibility?.() === false))) {
      focusSettingControl(codeSummary.hidden ? dom.patronCodeEnabled : codeSummary);
    }
  }

  function currentScopeForRequest() {
    return encodeURIComponent(state.scope || 'system');
  }

  function validateSettingsConfiguration(data) {
    const { orgId, stored, customizations, staffTemplateDefinitions } = data;
    const system = orgId === 'system';
    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const validScope = (view, library) => record(view) &&
      ['workflow', 'patron', 'email'].every(key => record(view[key]) || library && view[key] === null);
    if (!record(stored?.systemSettings) || !record(stored.polaris) || !validScope(stored.configuredSystem, false) ||
        !system && !validScope(stored.libraryOverride, true)) {
      throw new Error('The settings configuration is incomplete. Reload settings to try again.');
    }
    const sections = customizations?.sectionsByLibrary;
    if (customizations != null && (!record(customizations) ||
        !Array.isArray(customizations.selectedGroups) || !Array.isArray(customizations.selectedTemplateIds) ||
        !record(sections) || !Object.values(sections).every(Array.isArray)) ||
        staffTemplateDefinitions != null && (!Array.isArray(staffTemplateDefinitions) ||
          !staffTemplateDefinitions.every(item => isNonemptyString(item?.templateKey) &&
            Array.isArray(item.placeholders) && item.placeholders.every(field => isNonemptyString(field?.key))))) {
      throw new Error('The settings configuration is malformed. Reload settings to try again.');
    }
    // Population is destructive. Apply the editor's collection and version checks
    // while the snapshot is still staged, before navigation can commit departure.
    validateEditorSnapshot(data, system);
    if (system) {
      const origins = property(stored, 'origins');
      const copy = stored.systemSettings.patronEmbedAllowedOrigins;
      if (!Array.isArray(copy) || copy.length !== origins.length ||
          copy.some((origin, index) => origin !== origins[index])) {
        throw new Error('The System embed-origin snapshot is malformed. Reload settings before saving.');
      }
    }
  }

  async function fetchSettingsData(scope, signal) {
    const query = encodeURIComponent(scope);
    const reference = endpoint => authorizedJson(`/api/asap/staff/polaris/${endpoint}?orgId=${query}`, { signal })
      .catch(error => {
        if (isAbortError(error) || error.status === 401) throw error;
        return null;
      });
    const [settingsResponse, organizationsResponse, patronCodesResponse, tomResponse] = await Promise.all([
      authorizedJson(`/api/asap/staff/settings?orgId=${query}`, { signal }),
      authorizedJson('/api/asap/staff/organizations', { signal }),
      reference('patron-codes'),
      reference('promotion-toms')
    ]);
    const settings = settingsResponse?.data && settingsResponse.version === undefined
      ? settingsResponse.data
      : settingsResponse;
    if (String(settings?.orgId) !== scope || !isNonemptyString(settings?.version)) {
      throw new Error('The settings scope or version is invalid. Reload settings to try again.');
    }
    if (scope === 'system' ? settings.organization != null && settings.organization.id !== 1
      : settings.organization?.id !== Number(scope)) {
      throw new Error('The settings organization is inconsistent with the selected scope. Reload settings to try again.');
    }
    const patronCodeChoices = patronCodesResponse?.data ?? patronCodesResponse;
    const toms = tomResponse?.data ?? tomResponse;
    const data = {
      ...settings,
      patronCodeChoices: Array.isArray(patronCodeChoices) ? patronCodeChoices : [],
      patronCodeChoicesUnavailable: !Array.isArray(patronCodeChoices),
      promotionToms: Array.isArray(toms) && toms.every(tom => isNonemptyString(tom?.searchCode) &&
        (tom.description == null || typeof tom.description === 'string')) ? toms : null
    };
    validateSettingsConfiguration(data);
    return { organizationsResponse, data };
  }

  async function retryPatronCodes() {
    if (disposed || state.loading || state.pendingMutation || state.awaitingReload) return;
    const context = captureSettingsContext();
    const owner = state.data;
    const operation = reads.begin('administration-patron-codes');
    try {
      const response = await authorizedJson(`/api/asap/staff/polaris/patron-codes?orgId=${currentScopeForRequest()}`,
        { signal: operation.signal });
      if (!operation.isCurrent() || !isSettingsContextCurrent(context) || !state.visible ||
          state.data !== owner || state.loading || state.pendingMutation || state.awaitingReload) return;
      domainEditors.setCodeChoices(response?.data ?? response);
    } catch (error) {
      if (operation.isCurrent() && isSettingsContextCurrent(context) && state.data === owner &&
          !isAbortError(error) && error.status !== 401) notify(error.message || 'Patron-code lookup unavailable. Retry the lookup.', 'error');
    } finally {
      reads.finish('administration-patron-codes', operation.token);
    }
  }

  async function load(options = {}) {
    if (disposed || !state.staff || state.staff.role === 'staff' || readOwns()) return false;
    if (state.pendingMutation && state.pendingMutation !== options.owner) return false;
    if (!options.owner && !emailTest.retainForDeparture()) return false;
    const { action, report = notify, edits = captureEdits() } = options;
    const rosterOnly = action === 'roster';
    const review = state.unconfirmedMutation || state.awaitingReloadMutation;
    const staffReview = review?.slot === 'administration-staff-mutation' ? review : null;
    const sameScope = String(state.data?.orgId) === state.scope;
    const needsRoster = rosterOnly || staffReview || sameScope && !state.pendingMutation &&
      (state.activePanel === 'staff' || edits.staffCount || staffFeedback.has('roster'));
    if (!rosterOnly) {
      retireCopyAttempt();
      closeResetChooser();
      closeWorkflowPickers();
      if (options.owner !== polarisTest && options.owner?.slot !== 'administration-settings-organization-sync') cancelPolarisTest();
      reads.begin('administration-patron-codes').abort();
      emailTest.invalidate();
      placeholders.clear(); patronPlaceholders.clear(); suggestionLimitPlaceholders.clear();
    }
    if (action || needsRoster) reads.begin('administration-staff-access').abort();
    retireStaffFeedback('cancellation');
    const operation = beginSettingsOperation('administration-settings');
    const { context, signal } = operation;
    state.loading = operation;
    operation.action = action;
    operation.needsRoster = Boolean(needsRoster);
    operation.opener = options.opener;
    dom.refresh.disabled = true;
    if (action || needsRoster) dom.staffRefresh.disabled = true;
    syncOperationLock();
    updateDirtyState();
    const clearLoading = !options.silent && !rosterOnly ? report(loadingMessage()) : null;
    if (clearLoading) signal.addEventListener('abort', clearLoading, { once: true });
    if (action) dom.cancelLoading.focus();
    const current = () => isSettingsOperationCurrent(operation) && state.visible;
    const validationAtReadStart = new Map(staffValidations);
    let resolveSavedRowFocus = null;
    try {
      // Nothing is installed until every required response has been validated.
      let data, organizations;
      if (!rosterOnly) {
        const snapshot = await fetchSettingsData(context.scope, signal);
        if (!current()) return false;
        data = snapshot.data;
        organizations = validateOrganizationCatalog(snapshot.organizationsResponse, context.scope, data, state.staff.role === 'super_admin');
      }
      const users = needsRoster ? await readRoster(operation, staffReview) : null;
      if (!current()) return false;
      if (needsRoster && !users) {
        if (options.owner === polarisTest && polarisTest) report();
        if (staffReview && clearLoading?.isCurrent?.() !== false && !rosterOnly) {
          notifyReview(staffReviewOutcome(staffReview), 'warning', report);
        }
        return false;
      }
      if (!editsCurrent(edits)) {
        if (rosterOnly) return rosterFailure('Edits changed during roster reload. The new roster was not applied.', 'warning');
        state.settingsRefreshRequired = true;
        const clear = report('Settings edits changed during reload. Current values were not applied.', 'warning');
        if (clear) recoveryFeedback = { ...recoveryFeedback, clear };
        return false;
      }

      if (!rosterOnly) {
        clearRecoveryFeedback();
        acceptOrganizationCatalog(organizations);
        populateScopeOptions();
        const wasHidden = dom.form.hidden;
        if (!staffReview) retireMutationReview();
        resolveSavedRowFocus = sameScope && !action ? domainEditors.captureSavedRowFocus() : null;
        populate(data, { preservePatronCodeFocus: sameScope, preserveCommonAuthorsFocus: sameScope && !resolveSavedRowFocus,
          preserveStaffDrafts: Boolean(users), validationAtReadStart });
        state.settingsRefreshRequired = false;
        dom.form.hidden = false;
        if (wasHidden) dom.panels.find(item => item.dataset.settingsPanelContent === state.activePanel)?.focus({ preventScroll: true });
      }
      if (users) acceptRoster(users, operation, staffReview, !options.preserve, validationAtReadStart);
      if (!rosterOnly) {
        onRefreshed(context.owner, { kind: 'settings', scope: context.scope,
          changed: !staffReview && review?.outcome === 'uncertain',
          catalogChanged: review?.outcome === 'uncertain' &&
            ['administration-settings-organization-sync', 'administration-settings-participation'].includes(review.slot) });
        restoreCommonAuthorsFocus();
        patronPlaceholders.refresh();
      }
      if (action === 'discard' && clearLoading?.isCurrent?.() !== false) report('Settings changes discarded.', 'success');
      return true;
    } catch (error) {
      if (current() && !isAbortError(error) && error.status !== 401) {
        state.organizationsReady = false;
        const detail = error.message || 'Settings could not be loaded.';
        const clear = (state.outcomeUncertain
          ? notifyReview((review?.confirmed ? `${review.confirmed} The format deletion outcome is still uncertain. `
            : 'Settings change outcome is still uncertain. ') + 'Current values could not be reloaded. ' + detail, 'error', report)
          : report(detail, 'error')) ?? recoveryFeedback?.clear;
        if (sameScope && (action === 'discard' || recoveryFeedback?.message || state.conflict || state.awaitingReload || isSystem() || isDirty())) {
          recoveryFeedback = { action, message: detail, clear };
        } else {
          // A clean library Reload reports in the header without a save footer.
          recoveryFeedback = { clear };
        }
      }
      return false;
    } finally {
      if (clearLoading) {
        signal.removeEventListener('abort', clearLoading);
        clearLoading();
      }
      if (isSettingsOperationCurrent(operation)) {
        finishSettingsRead(true);
        if (state.visible && document.activeElement === document.body && resolveSavedRowFocus) {
          const savedRow = resolveSavedRowFocus();
          if (savedRow?.control) focusSettingControl(savedRow.control);
          else if (savedRow && dom.commonAuthorsOptions?.hidden && dom.commonAuthorsOptions.contains(savedRow.row)) {
            restoreSettingsActionFocus(true, commonAuthorsFocusTarget());
          } else restoreSettingsActionFocus(true);
        }
      }
      reads.finish('administration-settings', operation.token);
    }
  }

  function staffUsersUrl() {
    const scope = scopedStaffOrganizationId();
    return scope ? `/api/asap/staff/users?orgId=${encodeURIComponent(scope)}` : '/api/asap/staff/users';
  }

  function validStaffRoster(users) {
    if (!Array.isArray(users)) return false;
    const scope = scopedStaffOrganizationId(), ids = new Set();
    for (const user of users) {
      if (!validStaffAccount(user) || ids.has(user.id) || scope && String(user.organizationId) !== scope) return false;
      ids.add(user.id);
    }
    return true;
  }

  function rosterFailure(message, kind = 'error', review = null) {
    if (review) {
      review.verificationFailure = message;
      setStaffStatus(message, kind);
    } else setStaffStatus(message, kind, 'roster');
    renderRosterIssue();
    return null;
  }

  async function readRoster(operation, review) {
    let checkingSession = review && String(review.staffId) === String(operation.context.owner.id);
    try {
      if (checkingSession) {
        const verified = await refreshCurrentStaff(operation.context.owner);
        if (!isSettingsOperationCurrent(operation)) return null;
        if (!verified) return rosterFailure('Current staff session and roster could not be refreshed.', 'error', review);
        checkingSession = false;
      }
      const response = await authorizedJson(staffUsersUrl(), { signal: operation.signal });
      if (!isSettingsOperationCurrent(operation)) return null;
      const users = (response?.data ?? response)?.users;
      if (!validStaffRoster(users)) return rosterFailure('The staff roster is incomplete.', 'error', review);
      return users;
    } catch (error) {
      if (isSettingsOperationCurrent(operation) && !isAbortError(error) && error.status !== 401) {
        const message = checkingSession ? 'Current staff session could not be refreshed. ' + (error.message || '')
          : error.message || 'Staff access could not be loaded.';
        rosterFailure(message, 'error', review);
      }
      return null;
    }
  }

  function acceptRoster(users, operation, review, discard, validationAtReadStart) {
    state.staffUsers = users;
    const receipt = state.lastStaffCleanup;
    if (receipt && !users.some(user => user.id === receipt.staffId && user.version === receipt.version)) {
      receipt.clearStatus?.();
      state.lastStaffCleanup = null;
    }
    state.staffAccessLoaded = true;
    retireStaffFeedback('roster', 'discard', 'outcome', 'decision', 'cancellation');
    if (review) retireMutationReview();
    syncOperationLock();
    if (discard) resetStaffCreateDraft(validationAtReadStart);
    renderStaffUsers({ discard, validationAtReadStart });
    returningStaffEditors.clear();
    updateDirtyState();
    onRefreshed(operation.context.owner, { kind: 'staff', scope: review?.context.scope ?? operation.context.scope,
      changed: Boolean(review), confirmed: review?.outcome === 'committed' });
  }

  // Automatic panel reads and mutation verification retain their own currency.
  async function loadStaffAccess(options = {}) {
    if (disposed || !state.staff || state.staff.role === 'staff' || readOwns()) return false;
    if (state.pendingMutation && state.pendingMutation !== options.owner) return false;
    if (hasStaffDraft() && !options.discard && !options.preserve) return false;
    const edits = captureEdits(true);
    retireStaffFeedback('cancellation');
    const operation = beginSettingsOperation('administration-staff-access');
    const review = state.unconfirmedMutation || state.awaitingReloadMutation;
    const staffReview = review?.slot === 'administration-staff-mutation' ? review : null;
    const clearLoading = !options.silent && !staffFeedback.has('roster') && !staffValidations.size
      ? setStaffStatus(`Loading staff access for ${scopedStaffLabel()}...`) : null;
    const validationAtReadStart = new Map(staffValidations);
    const finish = () => {
      clearLoading?.();
      dom.staffRefresh.disabled = false;
      renderRosterIssue();
    };
    operation.signal.addEventListener('abort', finish, { once: true });
    dom.staffRefresh.disabled = true;
    renderRosterIssue();
    try {
      const users = await readRoster(operation, staffReview);
      if (!users || !isSettingsOperationCurrent(operation)) return false;
      if (!editsCurrent(edits)) {
        rosterFailure('Edits changed during roster reload. The new roster was not applied.', 'warning');
        return false;
      }
      dom.staffRefresh.disabled = false;
      acceptRoster(users, operation, staffReview, options.discard === true, validationAtReadStart);
      return true;
    } finally {
      operation.signal.removeEventListener('abort', finish);
      if (isSettingsOperationCurrent(operation)) {
        finish();
        queueStaffReveal(document.activeElement);
      }
      reads.finish('administration-staff-access', operation.token);
    }
  }

  function preservedStaffDrafts(staffId, values, consumes) {
    // Only a mounted roster PUT preserves other mounted roster drafts. A change
    // to the actor's session identity retires those owners, so it must wait.
    const keepsActor = String(staffId) !== String(state.staff?.id) ||
      (clean(values.email)?.toLowerCase() === clean(state.staff?.authenticationEmail)?.toLowerCase() &&
        values.role === state.staff?.role && Number(values.organizationId) === Number(state.staff?.organizationId));
    return rosterDrafts.has(consumes) && keepsActor
      ? [...staffRows.values()].filter(record => record.row.isConnected && record.dirty() && record.draft !== consumes).map(record => record.draft) : [];
  }

  async function mutateStaffUser(path, options, successMessage, staffId, consumes) {
    const focused = document.activeElement;
    const expectedActive = property(staffRows.get(String(staffId))?.user, 'active') !== false;
    const preserves = options.method === 'PUT' ? preservedStaffDrafts(staffId, options.body, consumes) : [];
    const mutation = beginSettingsMutation('administration-staff-mutation', consumes, preserves);
    if (!mutation) return;
    mutation.staffId = staffId;
    const account = staffRows.get(String(staffId));
    const editor = staffEditorLabel(account);
    const rejectionOwner = consumes || account;
    retireStaffFeedback(rejectionOwner, 'outcome');
    setStaffStatus(options.method === 'PUT' ? 'Saving staff changes...' : options.method === 'DELETE' ? 'Deactivating staff user...' : 'Saving staff access...');
    try {
      const response = await mutation.request(path, options);
      if (!validStaffLifecycleResponse(response, options.method, staffId)) throw unconfirmedResponseError();
      if (options.method === 'PUT' && !validStaffUpdateResponse(response.user, options.body, expectedActive)) throw unconfirmedResponseError();
      const cleanup = response.cleanup;
      const committedMessage = `${successMessage} ${cleanupSummary(cleanup)}`;
      recordCommitted(mutation, committedMessage);
      onStaffAccessCommitted(mutation.owner);
      if (!isSettingsOperationCurrent(mutation)) return null;
      if (consumes === staffCreateDraft) {
        resetStaffCreateDraft(); setStaffCreateOpen(false, true);
      }
      state.lastStaffCleanup = { staffId: response.user.id, version: response.user.version, cleanup };
      const record = staffRows.get(String(staffId));
      if (record) record.accept(response.user, true);
      // The validated receipt is accepted state even if the following GET
      // fails. Keep its counts and membership within the current roster scope.
      state.staffUsers = state.staffUsers.filter(user => String(property(user, 'id')) !== response.user.id);
      const scope = scopedStaffOrganizationId();
      if (!scope || String(response.user.organizationId) === scope) state.staffUsers.push(response.user);
      renderStaffUsers();
      const refreshed = await loadStaffAccess({ silent: true, owner: mutation, preserve: true });
      if (!isSettingsOperationCurrent(mutation)) return null;
      const receipt = state.lastStaffCleanup;
      if (receipt) {
        receipt.clearStatus = refreshed
          ? setStaffStatus(committedMessage, 'success')
          : setStaffStatus(`${committedMessage} Staff access could not be refreshed.`, 'error');
      } else {
        // The follow-up roster already superseded the saved account or version.
        setStaffStatus(successMessage, 'success');
      }
      return response;
    } catch (error) {
      const failureMessage = staffMutationFailure(error, options.method, mutation.outcome);
      recordFailure(mutation, failureMessage);
      if (!isSettingsOperationCurrent(mutation)) return null;
      if (mutation.outcome === 'committed') {
        mutation.verificationFailure = 'Current staff session and roster could not be refreshed.';
        setStaffStatus(`${successMessage} ${mutation.verificationFailure}`, 'error');
        return null;
      }
      if (mutation.outcome === 'uncertain') {
        setStaffStatus(failureMessage, 'error');
        return null;
      }
      retireStaffFeedback('action');
      if (error.status === 401 || isAbortError(error)) return null;
      if (error.beforeDispatch) {
        setStaffStatus(failureMessage, 'error');
        return null;
      }
      const rejectedLibrary = options.body.organizationId > 1 &&
        ['organization_inactive', 'organization_not_found', 'organization_not_library'].includes(error.response?.code);
      if (rejectedLibrary) {
        rejectedLibraries.set(options.body.organizationId, error.response.code);
        refreshStaffLibraries();
      }
      const refreshed = error.status === 409 && await loadStaffAccess({ silent: true, owner: mutation, preserve: true });
      if (!isSettingsOperationCurrent(mutation)) return null;
      if (account && staffRows.get(account.id) !== account) {
        const absent = refreshed && !staffRows.has(account.id) ? ' This account is no longer in the current roster.' : '';
        const outcome = `${editor} — ${failureMessage}${absent}`;
        if (state.activePanel === 'staff') setStaffStatus(outcome, 'error', 'outcome');
        else staffFeedback.set('outcome', { kind: 'error', clear: notifyOperation(outcome, 'error') });
        return null;
      }
      const guidance = refreshed && error.response?.code === 'stale_version' && staffDrafts.get(consumes)?.dirty()
        ? ' Review the refreshed roster and any remaining draft.' : '';
      const identity = error.response?.code === 'identity_already_exists' ? clean(options.body.email)?.toLowerCase() : null;
      setStaffStatus(`${editor} — ${failureMessage}${guidance}`, 'error', rejectionOwner, identity);
      if (rejectedLibrary) staffFeedback.get(rejectionOwner).rejectedLibrary = true;
      return null;
    } finally {
      finishSettingsMutation(mutation);
      if (isSettingsOperationCurrent(mutation)) {
        updateDirtyState();
        if (state.awaitingReload && state.visible && (document.activeElement === document.body ||
            (document.activeElement === focused && dom.form.contains(focused)))) {
          dom.refresh.focus();
        } else if (!state.awaitingReload && state.activePanel === 'staff' &&
            (document.activeElement === document.body || document.activeElement === focused)) {
          const record = staffRows.get(String(staffId));
          const fallback = staffId === null ? dom.staffCreateToggle
            : record?.row.hidden ? dom.staffShowInactive : record?.summary || dom.staffRefresh;
          const target = focused?.isConnected && focused !== document.body && !focused.matches(':disabled') &&
            !focused.closest('[hidden]') ? focused : fallback;
          target?.focus({ preventScroll: true });
        }
      }
    }
  }

  function staffMutationFailure(error, method, outcome) {
    const action = method === 'DELETE' ? 'Staff deactivation' : method === 'PUT' ? 'Staff save' : 'Staff access change';
    const status = Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? ` (HTTP ${error.status})` : '';
    const reference = error.correlationId ? ` Reference: ${error.correlationId}.` : '';
    const details = {
      stale_version: 'Staff access changed elsewhere.',
      staff_scope_forbidden: 'Your current access does not permit this staff change.',
      active_super_admin_required: 'At least one currently usable super administrator must remain.',
      identity_already_exists: 'This staff identity already exists or is already active.',
      staff_invariant_busy: 'Another staff access change is in progress.',
      organization_inactive: 'The selected library was inactive.',
      organization_not_found: 'The organization could not be found.',
      organization_not_library: 'The selected organization is not a library.',
      invalid_version: 'Refresh roster to obtain the current staff version.'
    };
    if (outcome === 'preparing') return `${action} was not sent${status}. ${error.message || 'Session verification failed.'}${reference}`;
    if (outcome === 'dispatched') {
      // The live verification status owns the guidance while review starts or stops.
      return `${action} outcome is uncertain${status}.${reference}`;
    }
    const detail = details[error.response?.code] || error.response?.message || 'The server did not confirm this staff change.';
    return `${action} failed${status}. ${detail}${reference}`;
  }

  async function createStaffUser() {
    if (!validateStaffValues(dom.staffEmail, dom.staffRole, dom.staffOrganization)) return;
    const role = dom.staffRole.value;
    const body = {
      email: clean(dom.staffEmail.value),
      role,
      organizationId: role === 'super_admin' ? 1 : Number(dom.staffOrganization.value)
    };
    await mutateStaffUser('/api/asap/staff/users', {
      method: 'POST',
      body
    }, 'Staff user saved.', null, staffCreateDraft);
  }

  function invalidStaffSelection(role, organization) {
    if (!roleChoices().some(choice => choice.value === role.value)) return role;
    if (role.value === 'super_admin') return organization.value === '1' ? null : organization;
    const user = staffRows.get(role.closest('[data-staff-id]')?.dataset.staffId)?.user;
    const library = state.organizations.find(item => String(item.id) === organization.value);
    return eligibleStaffLibrary(library, role.value, user) ? null : organization;
  }

  function retireCorrectedStaffSelection(role, organization) {
    const invalid = invalidStaffSelection(role, organization);
    if (invalid !== role) retireStaffFeedback(role);
    if (invalid !== organization) retireStaffFeedback(organization);
    if (!invalid) {
      const owner = role === dom.staffRole ? staffCreateDraft : staffRows.get(role.closest('[data-staff-id]')?.dataset.staffId)?.draft;
      if (staffFeedback.get(owner)?.rejectedLibrary) retireStaffFeedback(owner);
    }
  }

  function libraryCorrection(organization) {
    if (organization.disabled) return 'No active library is available for this account. Contact a super administrator.';
    return [...organization.options].some(option => !option.disabled)
      ? 'Select an active library.' : 'No active library is available for this role.';
  }

  function validateStaffValues(email, role, organization) {
    if (!clean(email.value)) {
      showStaffValidation(email, 'Email address is required.');
      return false;
    }
    if (!email.reportValidity()) return false;
    const invalid = invalidStaffSelection(role, organization);
    if (invalid) {
      showStaffValidation(invalid, invalid === organization ? libraryCorrection(organization) : 'Select a role.');
      return false;
    }
    return true;
  }

  function validStaffUpdateResponse(user, values, active) {
    return user.active === active && clean(user.userPrincipalName)?.toLowerCase() === values.email?.toLowerCase() &&
      user.notificationEmail === user.userPrincipalName && clean(user.displayName) === values.displayName &&
      user.role === values.role && user.organizationId === values.organizationId;
  }

  async function updateStaffUser(id, version, values, draft) {
    await mutateStaffUser(`/api/asap/staff/users/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: {
        version: stringValue(version),
        email: values.email,
        displayName: values.displayName,
        role: values.role,
        organizationId: values.organizationId
      }
    }, 'Staff changes saved.', id, draft);
  }

  async function changeStaffAccess(record) {
    const { id, user, version } = record;
    const context = captureSettingsContext();
    const current = () => isSettingsContextCurrent(context) && state.visible && state.activePanel === 'staff' &&
      !state.pendingMutation && !state.awaitingReload && !state.loading;
    const eligible = () => current() && staffRows.get(id) === record && drafts.owns(record.draft) &&
      dom.staffUsers.contains(record.row) && !record.conflict && !record.unavailable &&
      record.version === version && ['id', 'version', 'active', 'role', 'organizationId', 'userPrincipalName',
        'displayName', 'notificationEmail'].every(key => record.user[key] === user[key]);
    if (!eligible()) return;
    const displayName = staffUserDisplay(user);
    const approved = user.active
      ? await confirmSettings(`Deactivate ${displayName}?`,
        `${displayName} will lose staff access. Existing claim cleanup follows the saved staff-access rules.`, 'Deactivate staff', 'danger', eligible)
      : await confirmSettings(`Reactivate ${displayName}?`,
        `${displayName} will regain their saved staff access. Resolve unsaved edits separately.`, 'Reactivate staff', 'normal', eligible);
    if (!current()) return;
    if (!eligible()) {
      setStaffStatus(staffRows.has(id) && !record.unavailable
        ? 'This account changed. Review its current access before confirming again.'
        : 'This account is no longer in the current roster. Review staff access.', 'warning', 'decision');
      // A roster update can remove or hide the opener while the dialog holds focus.
      restoreRosterFocus(!record.row.isConnected || record.row.hidden);
      return;
    }
    if (!approved) return;
    await mutateStaffUser(`/api/asap/staff/users/${encodeURIComponent(id)}${user.active ? '' : '/reactivate'}`,
      { method: user.active ? 'DELETE' : 'POST', body: { version } },
      user.active ? 'Staff user deactivated.' : 'Staff user reactivated.', id, null);
  }

  function collectScoped(section, fields) {
    const result = {};
    for (const [key, id, kind] of fields) {
      const input = document.getElementById(id);
      if (!input) continue;
      const field = input.closest('[data-setting-section]');
      if (isSystem()) {
        const current = input.type === 'checkbox' ? input.checked : input.value;
        if (state.baselineSnapshot.find(item => item[0] === id)?.[1] === current) continue;
      } else {
        const intent = state.scalarIntents.get(`${section}.${key}`);
        if (!intent) continue;
        if (intent === 'reset') { result[key] = null; continue; }
      }
      const value = readControl(input, kind);
      if (kind === 'text' && value === null && field?.dataset.secret === 'true') continue;
      result[key] = value;
    }
    return result;
  }

  function unchangedBibPattern(control) {
    return control.id === 'leap-bib-url-pattern' &&
      state.baselineSnapshot.find(([id]) => id === control.id)?.[1] === control.value;
  }

  function collectSystem() {
    const result = {};
    for (const [key, id] of SYSTEM_FIELDS) {
      const control = document.getElementById(id);
      if (unchangedBibPattern(control)) continue;
      // Let System validation trim BIB patterns. JS trim() would remove literal U+FEFF.
      result[key] = key === 'leapBibUrlPattern' ? control.value || null : readControl(control);
    }
    result.patronEmbedAllowedOrigins = document.getElementById('patron-embed-allowed-origins').value
      .split(/\r?\n/).map(clean).filter(Boolean);
    return result;
  }

  function collectPolaris() {
    const result = {};
    for (const [key, id] of POLARIS_FIELDS) result[key] = readControl(document.getElementById(id),
      document.getElementById(id).type === 'number' ? 'number' : 'text');
    const apiKey = clean(document.getElementById('polaris-api-key').value);
    const password = clean(document.getElementById('polaris-admin-pass').value);
    if (apiKey) result.apiKey = apiKey;
    if (password) result.adminPassword = password;
    return result;
  }

  function builtinTemplateField(key, role, value) {
    const baseline = state.baselineTemplates.get(key);
    const intent = state.templateIntents.get(`${key}.${role}`);
    if (isSystem() ? value !== baseline.display[role] : intent === 'pin') {
      const inherit = !isSystem() && !key.startsWith('staff_') && !hasTemplateText(value);
      return { effective: inherit ? baseline.inherited[role] ?? '' : value, write: value };
    }
    if (intent === 'reset' && baseline.effective.overridden) {
      return { effective: baseline.inherited[role] ?? '', write: null };
    }
    return { effective: baseline.effective[role] ?? '' };
  }

  function collectTemplates(domainData) {
    const rows = [];
    const append = (row, editor) => {
      placeholders.validate([row], isSystem(), editor);
      rows.push(row);
    };
    for (const [key, prefix, subjectId, bodyId] of TEMPLATE_FIELDS) {
      const row = { templateKey: key };
      for (const [role, id] of [['subject', subjectId], ['body', bodyId]]) {
        const { write } = builtinTemplateField(key, role, document.getElementById(id).value);
        if (write !== undefined) row[role] = write;
      }
      if (Object.keys(row).length === 1) continue;
      if (!isSystem()) row.sourceTemplateId = stringValue(state.baselineTemplates.get(key).inherited.id);
      append(row, root.querySelector(`[data-template-key="${key}"]`));
    }
    if (domainData?.domainsChanged?.templates) {
      for (const item of domainData.templates) {
        const editor = root.querySelector(`[data-template-ui-id="${item.uiId}"]`);
        if (item.isCustom) {
          if (item.reset) {
            append({ templateKey: item.templateKey, isCustom: true, reset: true }, editor);
            continue;
          }
          const row = { templateKey: item.templateKey, isCustom: true };
          for (const key of ['displayName', 'subject', 'body', 'enabled', 'sortOrder']) {
            if (item[`${key}Changed`]) row[key] = item[key];
          }
          if (Object.keys(row).length > 2) append(row, editor);
          continue;
        }
        const row = {
          templateKey: item.templateKey,
          sourceTemplateId: item.sourceTemplateId || undefined
        };
        if (item.reset) {
          row.reset = true;
        } else {
          // Resets remove accepted columns. Without a lineage row they have
          // nothing to remove; only a remaining explicit pin can create a row.
          const writesField = key => item[`${key}Changed`] &&
            (isSystem() || item.hadOverride || item.fieldIntents?.[key] === 'pin');
          if (writesField('subject')) row.subject = item.fieldIntents?.subject === 'reset' ? null : item.subject;
          if (writesField('body')) row.body = item.fieldIntents?.body === 'reset' ? null : item.body;
          if (writesField('displayName')) row.displayName = item.fieldIntents?.displayName === 'reset' ? null : item.displayName;
          if (writesField('enabled')) row.enabled = item.fieldIntents?.enabled === 'reset' ? true : item.enabled;
          if (isSystem() && item.sortOrderChanged) row.sortOrder = item.sortOrder;
        }
        if (row.reset || !isSystem() && item.overridden && !item.hadOverride || Object.keys(row).length > 2) append(row, editor);
      }
    }
    return rows;
  }

  function collectPayload() {
    const payload = { orgId: state.scope, version: state.data.version };
    const workflow = collectScoped('workflow', WORKFLOW_FIELDS);
    const patron = collectScoped('patron', PATRON_FIELDS);
    const email = collectScoped('email', EMAIL_FIELDS);
    const domainData = domainEditors.collect();
    state.pendingDeletedFormats = Array.isArray(domainData.deletedFormats)
      ? domainData.deletedFormats.filter(item => item?.id)
      : [];
    const brandingInput = document.getElementById('branding-alt');
    const branding = {};
    if (isSystem()) {
      if (brandingInput.value !== state.baselineSnapshot.find(item => item[0] === 'branding-alt')?.[1]) {
        branding.altText = clean(brandingInput.value);
      }
    } else {
      const intent = state.scalarIntents.get('branding.altText');
      if (intent) branding.altText = intent === 'reset' ? null : clean(brandingInput.value);
      if (state.scalarIntents.has(LOGO_RESET_KEY) && hasSavedLibraryLogo()) branding.clearLogo = true;
    }

    if (isSystem() && promotionTomsChanged(new Map(state.baselineSnapshot))) {
      workflow.excludedPromotionToms = JSON.parse(dom.promotionTomSelection.value);
    }
    payload.workflow = workflow;
    payload.patron = patron;
    payload.email = email;
    const domainValues = domainData.values;
    if (domainData.domainsChanged.publication) {
      payload.patron.publicationOptions = isSystem() || !domainValues.publicationUseSystem
        ? domainValues.publication
        : null;
    }
    if (domainData.domainsChanged.creators) {
      payload.workflow.commonAuthorsList = isSystem() || !domainValues.creatorsUseSystem
        ? domainValues.creators
        : null;
    }
    if (domainData.domainsChanged.codes) {
      payload.workflow.allowedPatronCodeIds = isSystem() || !domainValues.codesUseSystem
        ? domainValues.codes.map(value => Number(value))
        : null;
    }
    if (domainData.domainsChanged.providers) payload.providers = domainData.writes.providers;
    if (domainData.domainsChanged.formats) payload.formats = domainData.writes.formats;
    if (domainData.domainsChanged.rules) payload.formatRules = domainData.writes.rules;
    if (domainData.domainsChanged.fields && !isSystem()) payload.customFields = domainValues.fields;
    if (domainData.domainsChanged.claims && !isSystem()) payload.autoClaimRules = domainValues.claims;
    if (isSystem()) {
      const replacement = clean(document.getElementById('email-postmark-token').value);
      if (replacement) payload.email.postmarkToken = replacement;
      if (document.getElementById('email-clear-postmark-token').checked) {
        payload.email.clearPostmarkToken = true;
      }
    }
    if (Object.keys(branding).length > 0) payload.branding = branding;

    if (isSystem()) {
      payload.systemSettings = collectSystem();
      payload.polaris = collectPolaris();
    }

    const templateRowsToSave = collectTemplates(domainData);
    if (isSystem() || templateRowsToSave.length > 0) payload.templates = templateRowsToSave;
    if (!isSystem()) {
      delete payload.systemSettings;
      delete payload.polaris;
    }
    return payload;
  }

  function clearSettingsValidation() {
    const notice = settingsValidationNotice;
    settingsValidationNotice = null;
    notice?.clear();
  }

  function refreshSettingsValidation() {
    const notice = settingsValidationNotice;
    if (!notice) return;
    if (notice.inlineControl) {
      if (!notice.inlineControl.isConnected || clean(notice.inlineControl.value)) clearSettingsValidation();
      return;
    }
    if (!notice.nativeControl) {
      if (settingsDraftChanged(notice.snapshot, notice.ownership)) clearSettingsValidation();
      return;
    }
    if (!isInvalidSetting(notice.nativeControl)) return clearSettingsValidation();
    const message = nativeValidationMessage(notice.nativeControl, notice.section);
    if (message === notice.message) return;
    notice.message = message;
    notice.update(message);
  }

  function reportDraftError(message, { inlineControl, nativeControl, section } = {}) {
    const clear = notifyOperation(message, 'error');
    let correction;
    if (inlineControl) {
      // Keep the correction out of the wrapping label's name. The explicit
      // description still includes it alongside any existing field help.
      correction = node('span', { id: 'settings-draft-error', className: 'settings-message error',
        'aria-hidden': 'true', text: message });
      inlineControl.after(correction);
      const help = inlineControl.getAttribute('aria-describedby');
      inlineControl.setAttribute('aria-describedby', [help, correction.id].filter(Boolean).join(' '));
    }
    // Programmatic dependency writes need not emit events or advance the consent revision.
    const owner = inlineControl ? { inlineControl }
      : nativeControl ? { nativeControl, section, update: clear.update }
      : { snapshot: snapshotForm(dom.form), ownership: ownershipSnapshot() };
    settingsValidationNotice = { message, ...owner, clear() {
      clear();
      if (!correction) return;
      correction.remove();
      const remaining = (inlineControl.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== correction.id);
      if (remaining.length) inlineControl.setAttribute('aria-describedby', remaining.join(' '));
      else inlineControl.removeAttribute('aria-describedby');
    } };
    updateDirtyState();
  }

  function isInvalidSetting(field) {
    // Roster editors validate on their own actions.
    return field.form === dom.form && field.willValidate && !field.validity.valid && !unchangedBibPattern(field) &&
      !field.closest('[data-settings-ignore="true"], [inert]');
  }

  function revealValidationControl(control) {
    const panel = control.closest('[data-settings-panel-content]').dataset.settingsPanelContent;
    const section = settingsPanelLabels.get(panel);
    if (state.activePanel !== panel && !activatePanel(panel, true)) {
      const label = settingLabel(control);
      notifyOperation(`Resolve the email test recovery notice before opening ${section} to correct ${label}.`, 'error');
      return null;
    }
    openSettingEditor(control);
    if (dom.commonAuthorsOptions.contains(control) && !dom.commonAuthorsEnabled.checked) {
      commonAuthorsReveal = 'validation';
      syncCommonAuthorsOptions();
    }
    return section;
  }

  function settingLabel(control) {
    return settingsFields.find(field => field.control === control)?.label ||
      control.labels?.[0]?.textContent.trim() || 'the highlighted setting';
  }

  function nativeValidationMessage(control, section) {
    return `Correct ${settingLabel(control)} in ${section}. ${control.validationMessage}`;
  }

  function revealInvalidSetting() {
    const control = [...dom.form.elements].find(isInvalidSetting);
    if (!control) return false;
    const section = revealValidationControl(control);
    if (!section) return true;
    reportDraftError(nativeValidationMessage(control, section), { nativeControl: control, section });
    syncPatronCodeConfiguration();
    focusSettingControl(control);
    control.reportValidity();
    return true;
  }

  async function saveSettings(event) {
    event?.preventDefault();
    if (readOwns() || !state.visible || !state.data || !isDirty() || state.conflict || state.awaitingReload ||
        state.saving || state.pendingMutation || dom.form.inert) return;
    clearSettingsValidation();
    if (revealInvalidSetting()) return;
    if (isSystem() && (state.loading || !state.organizationsReady)) {
      notifyFooterOutcome('The organization list is unavailable or incomplete. Reload settings before saving.', 'error');
      return;
    }
    if (dom.logo.files?.length) {
      notifyOperation('The selected logo image is still a draft. Use Save logo or remove the image selection before saving settings.', 'error');
      dom.saveLogo.focus();
      return;
    }
    const focus = document.activeElement;
    const saveHadFocus = dom.saveBar.contains(focus) || dom.form.contains(focus);
    let payload;
    templateValidationTarget = {};
    try {
      payload = collectPayload();
    } catch (error) {
      const message = error.message || 'The settings are invalid. Reload settings before saving.';
      if (templateValidationTarget?.message === message) {
        placeholders.ownValidationNotice(templateValidationTarget.control, message, notifyOperation(message, 'error'));
      } else {
        const control = error.validationControl;
        if (control && !revealValidationControl(control)) return;
        reportDraftError(message, { inlineControl: control });
        if (control && !dom.saveBar.contains(focus)) focusSettingControl(control);
        else focusSettingControl(dom.save.disabled ? dom.refresh : dom.save);
      }
      return;
    } finally {
      templateValidationTarget = null;
    }
    const mutation = beginSettingsMutation('administration-settings-save', settingsDraft);
    if (!mutation) return;
    state.saving = true;
    updateDirtyState();
    notifyOperation('Saving settings...');
    let committed = false;
    let deletedFormatCount = 0;
    let totalFormatDeletes = 0;
    const committedMessage = () => totalFormatDeletes > 0
      ? `Settings saved. Format deletions confirmed: ${deletedFormatCount} of ${totalFormatDeletes}.`
      : 'Settings saved.';
    try {
      const deletedFormats = state.pendingDeletedFormats.slice();
      totalFormatDeletes = deletedFormats.length;
      const response = await mutation.request('/api/asap/staff/settings', {
        method: 'POST',
        body: payload
      });
      if (response?.code !== 'saved' || response.data?.orgId !== mutation.context.scope ||
          !isNonemptyString(response.data?.version)) {
        throw unconfirmedResponseError();
      }
      committed = true;
      recordCommitted(mutation, committedMessage(), mutation.context.scope);
      if (!isSettingsOperationCurrent(mutation)) return;
      if (payload.polaris?.apiKey) {
        document.getElementById('polaris-api-key-status').textContent =
          'API key replacement saved. Reload settings to refresh the credential status.';
      }
      if (payload.polaris?.adminPassword) {
        document.getElementById('polaris-admin-pass-status').textContent =
          'System staff password replacement saved. Reload settings to refresh the credential status.';
      }
      if (payload.email?.clearPostmarkToken) {
        dom.postmarkTokenStatus.textContent = 'Postmark token removal saved. Reload settings to refresh credential status.';
      } else if (payload.email?.postmarkToken) {
        dom.postmarkTokenStatus.textContent = 'Postmark token replacement saved. Reload settings to refresh credential status.';
      }
      state.baselineSnapshot = snapshotForm(dom.form);
      domainEditors.setBaseline();
      state.awaitingReload = true;
      notifyOperation('Settings saved. Refreshing current values...', 'success');
      for (const format of deletedFormats) {
        if (!isSettingsOperationCurrent(mutation)) return;
        const id = encodeURIComponent(String(format.id));
        const version = encodeURIComponent(String(format.version || ''));
        const deletion = await mutation.request(`/api/asap/staff/settings/formats/${id}?version=${version}`, {
          method: 'DELETE'
        });
        if (deletion?.code !== 'format_deleted' || deletion.data?.formatId !== String(format.id)) {
          throw unconfirmedResponseError();
        }
        deletedFormatCount += 1;
        recordCommitted(mutation, committedMessage(), mutation.context.scope);
      }
      if (!isSettingsOperationCurrent(mutation)) return;
      const refreshed = await load({ silent: true, owner: mutation, report: notifyOperation });
      if (isSettingsOperationCurrent(mutation)) {
        notifyFooterOutcome(refreshed ? 'Settings saved.' :
          'Settings saved, but current values could not be refreshed. Reload before editing again.',
        refreshed ? 'success' : 'error');
      }
    } catch (error) {
      recordFailure(mutation, 'Settings change outcome is uncertain. Reload current values before retrying.', notifyFooterOutcome);
      if (!isSettingsOperationCurrent(mutation)) return;
      if (committed) {
        notifyReview(totalFormatDeletes > 0
          ? `${committedMessage()} Format deletion ${interruptionDetail(mutation)} Reload before editing again.`
          : 'Settings saved, but a follow-up action failed. Reload before editing again.', 'error', notifyFooterOutcome);
        return;
      }
      if (mutation.outcome === 'uncertain') {
        if (payload.email?.clearPostmarkToken) {
          dom.postmarkTokenStatus.textContent = 'Postmark token removal outcome is uncertain. Reload current settings before retrying.';
        } else if (payload.email?.postmarkToken) {
          dom.postmarkTokenStatus.textContent = 'Postmark token replacement outcome is uncertain. Reload current settings before retrying.';
        }
        return;
      }
      if (error.status === 401 || isAbortError(error)) return;
      let message = error.message || 'The settings could not be saved.';
      if (error.status === 409) {
        if (error.response?.code === 'stale_version') {
          reportConflict('saving again');
          return;
        } else if (error.response?.code === 'template_referenced') {
          message = 'This rejection template is used by auto-rejection. Your edits are retained. Review the workflow setting before deleting it.';
        }
      }
      reportDraftError(message);
    } finally {
      if (isSettingsContextCurrent(mutation.context)) state.saving = false;
      finishSettingsMutation(mutation);
      if (isSettingsContextCurrent(mutation.context)) {
        updateDirtyState();
        restoreSettingsActionFocus(saveHadFocus, dom.saveBar.hidden || dom.save.disabled ? dom.refresh : dom.save);
      }
    }
  }

  async function resetSettings() {
    if (!canResetAll()) return;
    if (!await confirmSettings(`Reset all inherited overrides for ${dom.saveScope.textContent}?`,
      `${isDirty() ? 'Discard unsaved settings changes and reset' : 'Reset'} this library's inherited overrides to the current system values? Library-owned custom fields, formats, rejection templates, auto-claim rules and their history are preserved.`,
      'Reset all inherited overrides', 'danger')) return;
    const mutation = beginSettingsMutation('administration-settings-reset', settingsDraft);
    if (!mutation) return;
    let committed = false;
    try {
      const response = await mutation.request(`/api/asap/staff/settings/reset?organizationId=${encodeURIComponent(organizationId())}`, {
        method: 'POST',
        body: { version: state.data.version }
      });
      if (response?.code !== 'reset' || response.data?.orgId !== mutation.context.scope ||
          !isNonemptyString(response.data?.version)) {
        throw unconfirmedResponseError();
      }
      committed = true;
      recordCommitted(mutation, 'Inherited overrides reset.', mutation.context.scope);
      if (!isSettingsOperationCurrent(mutation)) return;
      state.awaitingReload = true;
      notifyOperation('Inherited overrides reset. Refreshing current values...', 'success');
      const refreshed = await load({ silent: true, owner: mutation, report: notifyOperation });
      if (isSettingsOperationCurrent(mutation)) notifyFooterOutcome(refreshed ? 'Inherited overrides reset.' :
        'Inherited overrides reset, but current values could not be refreshed. Reload before editing.',
      refreshed ? 'success' : 'error');
    } catch (error) {
      recordFailure(mutation, 'Override reset outcome is uncertain. Reload current values before retrying.', notifyFooterOutcome);
      if (!isSettingsOperationCurrent(mutation)) return;
      if (committed) {
        notifyFooterOutcome('Inherited overrides reset, but current values could not be refreshed. Reload before editing.', 'error');
        return;
      }
      if (mutation.outcome === 'uncertain' || error.status === 401) return;
      if (error.status === 409) {
        reportConflict('resetting');
      } else {
        notifyFooterOutcome(error.message || 'The inherited overrides could not be reset.', 'error');
      }
    } finally {
      finishSettingsMutation(mutation);
      if (isSettingsContextCurrent(mutation.context)) {
        updateDirtyState();
        if (state.visible && (document.activeElement === document.body || document.activeElement === dom.resetTrigger)) {
          if (root.classList.contains('bounded')) restoreResetFocus();
          else dom.refresh.focus();
        }
      }
    }
  }

  async function saveLogo(clear = false) {
    if (!state.data || state.conflict || state.awaitingReload || state.pendingMutation || readOwns()) return;
    const withoutLogo = rows => rows.filter(([id]) => id !== 'branding-logo');
    const file = dom.logo.files?.[0];
    const hasOtherDraft = state.baselineOwnership !== ownershipSnapshot() ||
      !sameSnapshot(withoutLogo(state.baselineSnapshot), withoutLogo(snapshotForm(dom.form)));
    if ((hasOtherDraft || clear && file) &&
        !await confirmSettings('Update saved logo?', 'Discard unsaved settings changes or image selection before updating the saved logo?',
          clear ? 'Clear logo' : 'Save logo', 'danger')) return;
    if (!clear && !file) {
      notify('Choose an image before saving the logo.', 'error');
      return;
    }
    const body = new FormData();
    body.append('version', state.data.version || '');
    if (clear) body.append('clearLogo', 'true');
    else body.append('logo', file);
    dom.saveLogo.disabled = true;
    dom.clearLogo.disabled = true;
    const mutation = beginSettingsMutation('administration-settings-logo', settingsDraft);
    if (!mutation) return;
    let committed = false;
    try {
      const scope = encodeURIComponent(String(state.scope));
      const response = await mutation.request(`/api/asap/staff/settings/logo?orgId=${scope}`, {
        method: 'POST',
        body
      });
      const mutationOrganizationId = mutation.context.scope === 'system' ? 1 : Number(mutation.context.scope);
      if (response?.code !== 'branding_saved' || response.data?.organizationId !== mutationOrganizationId ||
          response.data?.hasLogo !== !clear || !isNonemptyString(response.data?.version)) {
        throw unconfirmedResponseError();
      }
      committed = true;
      recordCommitted(mutation, clear ? 'Logo cleared.' : 'Logo saved.', mutation.context.scope);
      if (!isSettingsOperationCurrent(mutation)) return;
      state.awaitingReload = true;
      releaseLogoDraft();
      dom.logo.value = '';
      dom.brandingPreview.hidden = true;
      dom.brandingPreviewSource.textContent = 'Image change saved. Reloading the effective preview.';
      dom.brandingStatus.textContent = clear ? 'Image cleared; refreshing the effective logo.' : 'Logo saved; refreshing the effective logo.';
      notify(dom.brandingStatus.textContent, 'success');
      const refreshed = await load({ silent: true, owner: mutation });
      if (!isSettingsOperationCurrent(mutation)) return;
      dom.brandingStatus.textContent = refreshed
        ? clear ? 'Image cleared; effective logo refreshed.' : 'Logo saved; effective logo refreshed.'
        : 'Image change saved, but effective branding could not be refreshed. Reload before editing.';
      notifyMutationOutcome(dom.brandingStatus.textContent, refreshed ? 'success' : 'error');
    } catch (error) {
      recordFailure(mutation, 'Settings change outcome is uncertain. Reload current values before retrying.');
      if (!isSettingsOperationCurrent(mutation)) return;
      if (committed) {
        dom.brandingStatus.textContent = 'Image change saved, but effective branding could not be refreshed. Reload before editing.';
        notifyMutationOutcome(dom.brandingStatus.textContent, 'error');
        return;
      }
      if (mutation.outcome === 'uncertain') {
        dom.brandingStatus.textContent = 'Image change outcome is uncertain. Reload effective branding before retrying.';
        notifyReview(dom.brandingStatus.textContent, 'error');
        return;
      }
      if (error.status !== 401 && !isAbortError(error)) {
        const preview = file ? ' The image preview is still unsaved.' : '';
        dom.brandingStatus.textContent = (error.message || 'Logo could not be saved.') + preview;
        if (error.status === 409 && error.response?.code === 'stale_version') reportConflict('saving again');
        else notify(dom.brandingStatus.textContent, 'error');
      }
    } finally {
      finishSettingsMutation(mutation);
      if (isSettingsContextCurrent(mutation.context)) {
        dom.saveLogo.disabled = false;
        dom.clearLogo.disabled = false;
        updateDirtyState();
      }
    }
  }

  async function testPolaris() {
    if (disposed || !state.staff || !state.visible || !root.isConnected || !isSystem() ||
        state.pendingMutation || state.awaitingReload || readOwns() || polarisTest) return;
    const edits = captureEdits();
    if (isDirty() && !await confirmSettings('Test saved Polaris configuration?',
      'Test the saved Polaris configuration and discard current unsaved edits?', 'Discard edits and test', 'danger')) return;
    if (polarisTest) return;
    const operation = beginSettingsOperation('administration-polaris-test');
    polarisTest = operation;
    dom.testPolaris.disabled = true;
    setPolarisFeedback(dom.polarisResult, 'Testing saved Polaris connection...');
    try {
      if (isDirty() && !await load({ silent: true, owner: operation, edits,
        report: () => setPolarisFeedback(dom.polarisResult, 'The Polaris connection test could not start because saved settings could not be reloaded.', 'error') })) return;
      if (!isSettingsOperationCurrent(operation)) return;
      setPolarisFeedback(dom.polarisResult, 'Testing saved Polaris connection...');
      const response = await authorizedJson('/api/asap/staff/polaris/test', {
        method: 'POST',
        body: {},
        signal: operation.signal
      });
      if (!isSettingsOperationCurrent(operation)) return;
      if (response?.code !== 'polaris_connected' || response.data?.connected !== true ||
          !isNonnegativeInt32(response.data?.organizationCount)) {
        throw new Error('Polaris connection response is incomplete.');
      }
      const data = response.data;
      setPolarisFeedback(dom.polarisResult, `Connected; ${data.organizationCount} organizations available.`, 'success');
    } catch (error) {
      if (isSettingsOperationCurrent(operation) && error.status !== 401 && !isAbortError(error)) {
        const unavailable = error.status === 502 || error.response?.code === 'polaris_unavailable';
        setPolarisFeedback(dom.polarisResult, unavailable ? 'Polaris is unavailable.' : 'The Polaris connection test could not be completed.', 'error');
      }
    } finally {
      if (polarisTest === operation) { polarisTest = null; if (!disposed) syncProviderActions(); }
      reads.finish('administration-polaris-test', operation.token);
    }
  }

  async function syncOrganizations() {
    if (!isSystem()) return;
    const mutation = beginSettingsMutation('administration-settings-organization-sync', null);
    if (!mutation) return;
    dom.syncOrganizations.disabled = true;
    setPolarisFeedback(dom.syncResult, 'Synchronizing Polaris organizations...');
    try {
      const response = await mutation.request('/api/asap/staff/organizations/sync', {
        method: 'POST',
        body: {}
      });
      if (response?.code !== 'synced' || !isNonnegativeInt32(response.data?.received) ||
          !isNonnegativeInt32(response.data?.changed)) {
        throw unconfirmedResponseError();
      }
      recordCommitted(mutation, 'Polaris organizations synchronized.', 'system');
      onOrganizationCatalogCommitted(mutation.owner);
      if (!isSettingsOperationCurrent(mutation)) return;
      const summary = `Synchronized ${response.data.received} organizations.`;
      setPolarisFeedback(dom.syncResult, `${summary} Refreshing current values...`);
      const refreshed = await load({ silent: true, owner: mutation, report: () => {} });
      if (isSettingsOperationCurrent(mutation)) setPolarisFeedback(dom.syncResult, refreshed
        ? summary : `${summary} Current values could not be refreshed. Reload before editing.`, refreshed ? 'success' : 'error');
    } catch (error) {
      recordFailure(mutation, 'Organization synchronization outcome is uncertain. Reload current values before retrying.',
        (message, kind) => setPolarisFeedback(dom.syncResult, message, kind));
      if (isSettingsOperationCurrent(mutation) && error.status !== 401 && !isAbortError(error)) {
        if (mutation.outcome === 'committed') {
          setPolarisFeedback(dom.syncResult, 'Polaris organizations synchronized, but current values could not be refreshed. Reload before editing.', 'error');
        } else if (mutation.outcome !== 'uncertain') {
          setPolarisFeedback(dom.syncResult, error.message || 'Organizations could not be synchronized.', 'error');
        }
      }
    } finally {
      finishSettingsMutation(mutation);
      if (isSettingsContextCurrent(mutation.context)) {
        dom.syncOrganizations.disabled = !isSystem();
        updateDirtyState();
      }
    }
  }

  async function setOrganizationActive(organization, active, action) {
    const ownsFocus = document.activeElement === action;
    if (!await confirmSettings(`${active ? 'Activate' : 'Deactivate'} ${organization.name}?`,
      `${active ? 'Enable' : 'Disable'} participation for ${organization.name}? The server will apply its current participation and session rules.`,
      active ? 'Activate library' : 'Deactivate library', active ? 'normal' : 'danger')) return;
    const mutation = beginSettingsMutation('administration-settings-participation', null);
    if (!mutation) return;
    let focusMoved = false;
    const focusEvents = new window.AbortController();
    if (ownsFocus) {
      const relinquishFocus = () => { focusMoved = true; };
      document.addEventListener('focusin', event => {
        if (event.target !== action && event.target !== document.body) relinquishFocus();
      }, { signal: focusEvents.signal });
      for (const event of ['pointerdown', 'keydown']) {
        document.addEventListener(event, relinquishFocus, { signal: focusEvents.signal, capture: true });
      }
    }
    try {
      const response = await mutation.request(`/api/asap/staff/organizations/${encodeURIComponent(organization.id)}/${active ? 'activate' : 'deactivate'}`, {
        method: 'POST',
        body: { version: organization.version }
      });
      if (response?.code !== (active ? 'activated' : 'deactivated') ||
          response.data?.organizationId !== Number(organization.id) ||
          !isNonnegativeInt32(response.data?.revokedPatronSessions) || !isNonemptyString(response.data?.version)) {
        throw unconfirmedResponseError();
      }
      const committedMessage = `${organization.name} ${active ? 'activated' : 'deactivated'}.`;
      recordCommitted(mutation, committedMessage, String(organization.id));
      onOrganizationCatalogCommitted(mutation.owner, { id: organization.id, active });
      if (!isSettingsOperationCurrent(mutation)) return;
      state.organizations = state.organizations.map(row => row.id === organization.id
        ? { ...row, isActive: active, version: response.data.version } : row);
      renderOrganizations();
      const refreshed = await load({ silent: true, owner: mutation });
      if (isSettingsOperationCurrent(mutation)) notifyMutationOutcome(refreshed
        ? committedMessage
        : `${committedMessage} Current values could not be refreshed.`,
      refreshed ? 'success' : 'error');
    } catch (error) {
      recordFailure(mutation, 'Settings change outcome is uncertain. Reload current values before retrying.');
      if (!isSettingsOperationCurrent(mutation) || mutation.outcome === 'uncertain') return;
      if (error.status === 409) {
        await load({ silent: true, owner: mutation });
        if (!isSettingsOperationCurrent(mutation)) return;
      }
      if (error.status !== 401 && !isAbortError(error)) notify(error.message || 'Organization participation could not be changed.', 'error');
    } finally {
      focusEvents.abort();
      finishSettingsMutation(mutation);
      if (isSettingsContextCurrent(mutation.context)) {
        updateDirtyState();
        const focused = document.activeElement;
        if (ownsFocus && !focusMoved && state.visible && state.activePanel === 'polaris' && isSystem() &&
            (focused === action || focused === document.body || focused === document.documentElement)) {
          const updatedAction = dom.organizations.querySelector(`[data-organization-id="${organization.id}"] [role="switch"]`);
          const target = state.awaitingReload ? dom.refresh : updatedAction || dom.organizationCatalog;
          if (target?.isConnected && !target.matches(':disabled') && !target.closest('[hidden], [inert]') &&
              !(dom.form.contains(target) && dom.form.inert)) target.focus();
        }
      }
    }
  }

  async function changeScope(next = dom.scope.value, reveal) {
    if (next === state.scope) return;
    if (state.pendingMutation) {
      dom.scope.value = state.scope;
      state.pendingMutation.clearWait = notifyOperation('Wait for the settings change to finish before switching scope.', 'warning');
      return;
    }
    if (state.outcomeUncertain) {
      dom.scope.value = state.scope;
      notifyReview(uncertainDeparture('switching scope'), 'warning');
      return;
    }
    dom.scope.value = state.scope;
    const departure = await prepareDeparture();
    if (!departure) return false;
    const target = await prepareScope(next, departure.isCurrent);
    if (!target?.isCurrent() || !await departure.revalidate() || !target.isCurrent() || !departure.commit()) return false;
    target.accept();
    const panel = reveal?.(false) ? state.activePanel : undefined;
    onScopeChange?.(next, panel);
    if (!reveal && state.activePanel === 'staff') await loadStaffAccess({ silent: true });
    return true;
  }

  // Loading another scope must leave the current form, logo and roster owned
  // until Navigation commits consent for the still-current source drafts.
  async function prepareScope(scope, navigationCurrent = () => true) {
    if (disposed || !state.staff || state.staff.role === 'staff') return null;
    closeWorkflowPickers();
    const operation = beginSettingsOperation('administration-scope');
    const current = () => !operation.signal.aborted && isSettingsContextCurrent(operation.context) &&
      scopePreparation === operation && navigationCurrent();
    scopePreparation = operation;
    try {
      const { data, organizationsResponse } = await fetchSettingsData(scope, operation.signal);
      if (!current()) return null;
      const organizations = validateOrganizationCatalog(organizationsResponse, scope, data, state.staff?.role === 'super_admin');
      return { isCurrent: current, accept() {
        const sameScope = scope === state.scope;
        // A library version covers its overrides and inherited configuration.
        // A System version cannot vouch for every library's overrides.
        const unchangedLibrary = sameScope && !isSystem() && state.data?.version === data.version &&
          state.organizationsReady && !state.conflict && !state.awaitingReload;
        cancelSettingsOperations(scope); releaseLogoDraft();
        state.scope = scope;
        acceptOrganizationCatalog(organizations);
        state.staffUsers = []; state.staffAccessLoaded = false;
        populateScopeOptions();
        populate(data, { preserveCommonAuthorsFocus: sameScope });
        state.settingsRefreshRequired = false;
        renderStaffUsers(); dom.form.hidden = false; syncOperationLock(); dom.refresh.disabled = false;
        restoreCommonAuthorsFocus();
        onRefreshed(operation.context.owner, { kind: 'settings', scope, unchangedLibrary });
      } };
    } catch (error) {
      if (current() && !isAbortError(error) && error.status !== 401) {
        clearScopeReadError = notify(error.message || 'Settings could not be loaded.', 'error');
      }
      return null;
    } finally { reads.finish('administration-scope', operation.token); }
  }

  function activatePanel(name, updateUrl = false) {
    if (disposed || !dom.nav.some(button => button.dataset.settingsPanel === name) ||
        !state.staff || state.staff.role === 'staff') return false;
    const changed = name !== state.activePanel;
    if (changed) {
      if (!emailTest.retainForDeparture()) return false;
      if (state.activePanel === 'patron') retireCopyAttempt();
      closeResetActions();
      closeResetChooser();
      if (commonAuthorsReveal) {
        commonAuthorsReveal = null;
        syncCommonAuthorsOptions();
      }
      placeholders.clear(); patronPlaceholders.clear(); suggestionLimitPlaceholders.clear();
      closeWorkflowPickers();
    }
    state.activePanel = name;
    updateScopeOptionLabels();
    for (const button of dom.nav) {
      const active = button.dataset.settingsPanel === name;
      button.setAttribute('aria-selected', String(active));
      button.classList.toggle('active', active);
      button.tabIndex = active ? 0 : -1;
    }
    for (const panel of dom.panels) panel.hidden = panel.dataset.settingsPanelContent !== name;
    if (changed) dom.scroller.scrollTop = 0;
    dom.staffCreateForm.disabled = dom.staffCreateForm.hidden || name !== 'staff';
    for (const record of staffRows.values()) record.sync();
    if (name === 'patron') patronPlaceholders.refresh();
    if (name === 'templates') {
      renderSenderSummary();
      placeholders.refresh();
    }
    if (name === 'workflow') suggestionLimitPlaceholders.refresh();
    const panel = dom.panels.find(item => item.dataset.settingsPanelContent === name);
    (dom.form.inert ? dom.nav.find(button => button.dataset.settingsPanel === name) : panel)?.focus({ preventScroll: true });
    // Revisiting the panel can reuse the current read. Replacing it here
    // would sever the roster result from a pending global Reload or Discard.
    if (name === 'staff' && !state.awaitingReload && !dom.staffRefresh.disabled) void loadStaffAccess();
    emailTest.sync();
    if (updateUrl) onPanelChange?.(name);
    return true;
  }

  function populateScopeOptions() {
    const staffScope = state.staff?.role === 'super_admin'
      ? null
      : clean(state.staff?.organizationId);
    const selected = staffScope || state.scope;
    dom.scope.replaceChildren(node('option', { value: 'system', text: 'System level' }));
    const staffLibrary = state.organizations.find(item => isLibraryOrganization(item) && String(item.id) === staffScope);
    if (staffScope) {
      dom.scope.append(node('option', {
        value: staffScope,
        text: staffLibrary?.name || `Library ${staffScope}`
      }));
    } else {
      for (const organization of byDisplayLabel(state.organizations.filter(isLibraryOrganization))) {
        dom.scope.append(node('option', { value: String(organization.id), text: organization.name }));
      }
    }
    dom.scope.value = [...dom.scope.options].some(option => option.value === selected)
      ? selected
      : 'system';
    state.scope = dom.scope.value;
    dom.scopeField.hidden = state.staff?.role !== 'super_admin';
    const help = root.querySelector('#settings-scope-help');
    const description = isSystem()
      ? 'Configure shared settings and defaults for participating libraries. Individual libraries can customize supported settings.'
      : 'Configure settings for this library. Changes override system defaults where supported. Library-specific items are managed separately.';
    if (help.textContent !== description) help.textContent = description;
    updateScopeOptionLabels();
  }

  function updateScopeOptionLabels() {
    const sections = state.data?.customizations?.sectionsByLibrary;
    const names = new Map(state.organizations.map(item => [String(item.id), item.name]));
    for (const option of dom.scope.options) {
      if (option.value === 'system') continue;
      const name = names.get(option.value) || `Library ${option.value}`;
      option.textContent = name + (sections?.[option.value]?.includes(state.activePanel) ? ' (Customized)' : '');
    }
  }

  function setStaff(staff) {
    if (disposed) return;
    const replaced = actorKey(state.staff) !== actorKey(staff);
    if (replaced) {
      cancelSettingsOperations();
      pendingCommonAuthorsFocus = false;
      state.pendingMutation = null; state.saving = false;
      syncOperationLock(); dom.form.removeAttribute('aria-busy');
      releaseLogoDraft();
      state.data = null;
      state.settingsRefreshRequired = false;
      renderSavedCustomizations();
      state.organizations = [];
      state.organizationsReady = false;
      dom.form.hidden = true;
      dom.libraryScope.hidden = dom.resetTrigger.hidden = true;
    }
    state.staff = staff;
    emailTest.sync();
    tab.hidden = !staff || staff.role === 'staff';
    if (!replaced) return;
    if (staff?.role === 'super_admin') {
      if (!state.data) state.scope = 'system';
    } else if (staff) {
      state.scope = String(staff.organizationId);
    }
    state.staffUsers = [];
    state.staffAccessLoaded = false;
    populateScopeOptions();
    renderStaffUsers();
  }

  function interruptionDetail(operation) {
    return operation.outcome === 'preparing' ? 'was not sent.'
      : operation.outcome === 'rejected' ? 'was rejected.'
      : 'outcome is uncertain.';
  }

  function reportInterrupted(operation) {
    const action = operation.confirmed ? 'Format deletion' : 'Settings change';
    const detail = interruptionDetail(operation) + (['dispatched', 'uncertain'].includes(operation.outcome)
      ? ' Sign in again and check saved values before retrying.' : '');
    const message = [operation.confirmed, action, detail, operation.retirementReason].filter(Boolean).join(' ');
    onInterrupted(message, operation.owner, operation);
  }

  function signedOut(reason) {
    if (disposed) return;
    const operation = state.pendingMutation;
    if (operation && ['preparing', 'dispatched', 'rejected'].includes(operation.outcome)) {
      // Reserve this attempt's place now. A late result updates the same receipt.
      operation.retirementReason = reason || 'Sign in again to review the current values.';
      reportInterrupted(operation);
    }
    cancelSettingsOperations();
    pendingCommonAuthorsFocus = false;
    releaseLogoDraft();
    state.visible = false;
    dom.form.hidden = true;
    dom.libraryScope.hidden = true;
    state.staff = null;
    state.data = null;
    state.settingsRefreshRequired = false;
    renderSavedCustomizations();
    state.organizations = [];
    state.organizationsReady = false;
    state.staffUsers = [];
    state.staffAccessLoaded = false;
    state.baselineSnapshot = [];
    populateScopeOptions();
    renderStaffUsers();
    updateDirtyState();
  }

  function bind() {
    if (disposed || state.bound) return;
    state.bound = true;
    // Native inert handles user input. Also reject queued commands from the
    // affected editors, including synthetic activation of a disabled button.
    const blockOwnedEditor = event => {
      if (!readOwns(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    for (const name of ['click', 'keydown', 'beforeinput']) listen(dom.form, name, blockOwnedEditor, true);
    listen(dom.form, 'submit', saveSettings);
    syncSettingsScrolling = bindSettingsScrolling(root, events.signal);
    const trackInheritanceEdit = event => {
      const control = event.target;
      if (isSystem() || !state.data || !control.matches('input, textarea, select') || control.disabled) return;
      const value = control.type === 'checkbox' ? control.checked : control.value;
      if (!state.scalarDisplays.has(control.id) || state.scalarDisplays.get(control.id) === value) return;
      state.scalarDisplays.set(control.id, value);
      const template = control.closest('fieldset.settings-template[data-template-key]');
      if (template) {
        const role = control.matches('textarea') ? 'body' : 'subject';
        state.templateIntents.set(`${template.dataset.templateKey}.${role}`, 'pin');
        clearResetFeedback(`template:${template.dataset.templateKey}:${role}`);
        refreshBuiltinTemplateStatus(template.dataset.templateKey, role, control);
        return;
      }
      const field = control.closest('[data-setting-section][data-setting-key]');
      if (!field || field.dataset.systemOnly === 'true') return;
      const section = field.dataset.settingSection, key = field.dataset.settingKey;
      const resetSelection = key === 'outstandingTimeoutRejectionTemplateId' && !value;
      state.scalarIntents.set(`${section}.${key}`, resetSelection ? 'reset' : 'pin');
      refreshScalarStatus(section, key);
    };
    listen(dom.form, 'input', trackInheritanceEdit, true);
    listen(dom.form, 'change', trackInheritanceEdit, true);
    listen(dom.form, 'input', draftChanged);
    listen(dom.form, 'change', draftChanged);
    listen(dom.form, 'focusin', event => queueStaffReveal(event.target));
    listen(root, 'keydown', event => {
      // Keyboard use can reveal focus on a pointer-focused button without a
      // new focusin event. Recheck after its native activation and layout.
      if (event.target.matches?.('button')) queueStaffReveal(event.target);
    });
    listen(dom.form, 'input', event => {
      const control = event.target;
      if (control.type !== 'email' || !control.closest('#settings-staff')) return;
      const identity = clean(control.value)?.toLowerCase();
      if (identity) retireStaffFeedback(control);
      const owner = control === dom.staffEmail ? staffCreateDraft : staffRows.get(control.closest('[data-staff-id]')?.dataset.staffId)?.draft;
      const rejected = staffFeedback.get(owner)?.identity;
      if (rejected && rejected !== identity) retireStaffFeedback(owner);
    });
    const compactNavigation = window.matchMedia?.('(max-width: 760px)');
    const syncTabOrientation = () => dom.nav[0].parentElement.setAttribute('aria-orientation',
      (compactNavigation?.matches ?? window.innerWidth <= 760) ? 'horizontal' : 'vertical');
    syncTabOrientation();
    if (compactNavigation) listen(compactNavigation, 'change', syncTabOrientation);
    listen(dom.commonAuthorsEnabled, 'change', () => syncCommonAuthorsOptions());
    listen(dom.promotionTomSearch, 'input', openPromotionTomPicker);
    listen(dom.promotionTomSearch, 'click', openPromotionTomPicker);
    listen(dom.promotionTomSearch, 'keydown', promotionTomKeydown);
    listen(dom.promotionTomOptions, 'scroll', activePromotionTomOption);
    const tomPicker = dom.promotionTomSearch.parentElement;
    listen(tomPicker, 'focusout', event => {
      if (!tomPicker.contains(event.relatedTarget)) closePromotionTomPicker();
    });
    listen(dom.promotionTomOptions, 'pointerdown', event => {
      if (event.target.closest('[role="option"]')) event.preventDefault();
    });
    listen(dom.promotionTomOptions, 'pointerup', event => {
      // The listbox can take focus while the browser owns the scrollbar drag.
      if (event.button !== 0) return;
      if (document.activeElement === dom.promotionTomOptions) {
        dom.promotionTomSearch.focus({ preventScroll: true });
      }
      positionPromotionTomPicker();
    });
    listen(dom.promotionTomOptions, 'click', event => selectPromotionTom(event.target.closest('[role="option"]')));
    listen(dom.promotionTomChips, 'click', event => {
      const chip = event.target.closest('button')?.closest('[data-tom-code]');
      if (!chip || !canEditPromotionToms()) return;
      const index = [...dom.promotionTomChips.children].indexOf(chip);
      closePromotionTomPicker();
      renderPromotionTomChips(JSON.parse(dom.promotionTomSelection.value).filter(code => code !== chip.dataset.tomCode));
      const next = dom.promotionTomChips.children[Math.min(index, dom.promotionTomChips.children.length - 1)];
      (next?.querySelector('button') || dom.promotionTomSearch).focus();
      draftChanged();
    });
    const repositionTomPicker = () => {
      if (!dom.promotionTomOptions.hidden) positionPromotionTomPicker();
    };
    listen(dom.scroller, 'scroll', repositionTomPicker);
    listen(window, 'scroll', repositionTomPicker);
    listen(window, 'resize', repositionTomPicker);
    if (window.visualViewport) {
      listen(window.visualViewport, 'resize', repositionTomPicker);
      listen(window.visualViewport, 'scroll', repositionTomPicker);
    }
    const pickerLayout = window.ResizeObserver ? new window.ResizeObserver(repositionTomPicker) : null;
    pickerLayout?.observe(dom.scroller);
    pickerLayout?.observe(dom.promotionTomSearch);
    events.signal.addEventListener('abort', () => pickerLayout?.disconnect(), { once: true });
    listen(dom.patronCodeConfiguration, 'toggle', () => {
      if (!dom.patronCodeConfiguration.open) domainEditors.closeCodePicker();
    });
    for (const id of [
      'outstanding-timeout-enabled', 'outstanding-timeout-send-email',
      'hold-pickup-timeout-enabled', 'pending-hold-timeout-enabled', 'additional-copy-timeout-enabled'
    ]) {
      listen(document.getElementById(id), 'change', applyTimeoutDependencies);
    }
    listen(dom.systemStaffUrl, 'input', () => renderCurrentStaffUrlSuggestion());
    listen(dom.systemStaffUrl, 'change', () => renderCurrentStaffUrlSuggestion());
    listen(dom.useCurrentStaffUrl, 'click', () => {
      if (!currentStaffUrlSuggestion || disposed || !state.visible || state.staff?.role !== 'super_admin' ||
          !isSystem() || state.activePanel !== 'staff' || !state.data || loadingSettings() || state.saving ||
          state.pendingMutation || state.awaitingReload || state.outcomeUncertain || dom.form.inert ||
          dom.useCurrentStaffUrl.matches(':disabled') || dom.systemStaffUrl.matches(':disabled')) return;
      dom.systemStaffUrl.value = currentStaffUrlSuggestion;
      dom.systemStaffUrl.focus();
      dom.systemStaffUrl.dispatchEvent(new window.Event('input', { bubbles: true }));
      dom.systemStaffUrl.dispatchEvent(new window.Event('change', { bubbles: true }));
      renderCurrentStaffUrlSuggestion('applied');
    });
    listen(dom.scope, 'change', () => changeScope());
    for (const button of root.querySelectorAll('[data-settings-target]')) {
      const target = root.querySelector(`#${button.dataset.settingsTarget}`);
      const panel = target.closest('[data-settings-panel-content]');
      const inPage = button.matches('a');
      const reveal = (updateUrl = true) => {
        const name = panel.dataset.settingsPanelContent;
        if ((inPage && name === state.activePanel) || activatePanel(name, updateUrl)) {
          target.focus({ preventScroll: true });
          target.scrollIntoView?.({ block: 'start', inline: 'nearest', behavior: 'instant' });
          return true;
        }
      };
      listen(button, 'click', event => {
        if (inPage) event.preventDefault();
        if (!state.visible || !state.data || loadingSettings() || state.pendingMutation || state.awaitingReload ||
            dom.form.inert || button.matches(':disabled') || button.closest('[hidden]')) return;
        if (button.hasAttribute('data-settings-system-shortcut') && !isSystem()) {
          if (state.staff?.role !== 'super_admin') return;
          void changeScope('system', reveal);
        } else reveal();
      });
    }
    for (const [buttonId, control, label] of [
      ['copy-patron-public-url', dom.publicUrl, 'Patron URL'],
      ['copy-patron-iframe', dom.iframeMarkup, 'Iframe markup'],
      ['copy-patron-loader', dom.loaderMarkup, 'Auto-resizing loader markup']
    ]) {
      const button = root.querySelector(`#${buttonId}`);
      listen(button, 'click', () => copyPublicValue(button, control, label));
    }
    listen(dom.logo, 'change', previewLogoFile);
    listen(dom.discardLogoDraft, 'click', () => {
      releaseLogoDraft();
      dom.logo.value = '';
      dom.discardLogoDraft.hidden = true;
      dom.brandingStatus.textContent = 'Unsaved image selection removed.';
      renderBrandingPreview();
      draftChanged();
    });
    listen(document.getElementById('branding-alt'), 'input', renderBrandingPreview);
    for (const button of dom.nav) {
      button.tabIndex = button.dataset.settingsPanel === state.activePanel ? 0 : -1;
      listen(button, 'click', () => activatePanel(button.dataset.settingsPanel, true));
      listen(button, 'keydown', event => {
        if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const index = dom.nav.indexOf(button);
        const offset = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
        const target = event.key === 'Home' ? dom.nav[0]
          : event.key === 'End' ? dom.nav.at(-1)
          : dom.nav[(index + offset + dom.nav.length) % dom.nav.length];
        for (const item of dom.nav) item.tabIndex = item === target ? 0 : -1;
        target.focus();
      });
    }
    listen(dom.cancelLoading, 'click', () => {
      if (!state.loading?.action) return;
      cancelSettingsLoad(true);
      // Either kind of refresh supersedes this transient notice. Keep the
      // configuration failure and mutation review callbacks independent.
      const clear = notifyOperation('Loading canceled. Current values were kept.');
      staffFeedback.set('cancellation', { clear });
    });
    const refresh = async (action, opener) => {
      if (state.loading || !state.visible || action !== 'reload' && state.awaitingReload ||
          action === 'roster' && state.activePanel !== 'staff' || action === 'discard' && !isDirty()) return;
      if (state.pendingMutation) {
        state.pendingMutation.clearWait = notifyOperation('Wait for the settings change to finish before reloading.', 'warning');
        return;
      }
      const review = state.awaitingReloadMutation || state.unconfirmedMutation;
      if (review?.slot === 'administration-staff-mutation' && review.preserves?.length) {
        return load({ action: 'roster', opener, preserve: true, edits: captureEdits(true) });
      }
      const edits = captureEdits(action === 'roster');
      const decision = action === 'roster'
        ? ['Refresh staff roster?', 'Discard unsaved staff edits and refresh the roster?', 'Discard edits and refresh']
        : action === 'discard'
        ? ['Discard settings changes?', 'Discard unsaved settings changes?', 'Discard changes']
        : ['Reload settings?', 'Discard unsaved settings changes and reload?', 'Discard changes and reload'];
      if (edits.values.size && !await confirmSettings(...decision, 'danger', undefined, edits)) return;
      if (state.loading || !editsCurrent(edits, true)) return;
      await load({ action, opener, edits, report: notifyOperation });
    };
    listen(dom.refresh, 'click', () => refresh('reload', dom.refresh));
    listen(dom.discard, 'click', () => refresh('discard', dom.discard));
    listen(dom.staffRefresh, 'click', () => refresh('roster', dom.staffRefresh));
    listen(dom.resetTrigger, 'click', () => {
      if (state.visible && !dom.resetTrigger.disabled && !dom.resetTrigger.hidden && !dom.form.inert) {
        dom.resetActions.showModal();
      }
    });
    listen(dom.closeResetActions, 'click', () => closeResetActions(true));
    listen(dom.resetActions, 'cancel', event => {
      event.preventDefault();
      closeResetActions(true);
    });
    listen(dom.reset, 'click', () => {
      if (!dom.resetActions.open) return;
      closeResetActions(true);
      void resetSettings();
    });
    listen(dom.resetIndividual, 'click', () => {
      if (!dom.resetActions.open) return;
      closeResetActions(true);
      openResetChooser();
    });
    listen(dom.closeResetChooser, 'click', () => closeResetChooser(true));
    listen(dom.resetChooser, 'cancel', event => {
      event.preventDefault();
      closeResetChooser(true);
    });
    listen(dom.resetChoices, 'click', event => {
      const key = event.target.closest('button[data-reset-choice]')?.dataset.resetChoice;
      if (key) revealSavedReset(key);
    });
    listen(dom.testPolaris, 'click', testPolaris);
    listen(dom.syncOrganizations, 'click', syncOrganizations);
    listen(dom.staffRole, 'change', () => populateStaffCreateControls());
    listen(dom.staffOrganization, 'change', () => retireCorrectedStaffSelection(dom.staffRole, dom.staffOrganization));
    listen(dom.staffCreate, 'click', createStaffUser);
    listen(dom.staffCreateToggle, 'click', () => setStaffCreateOpen(dom.staffCreateForm.hidden, true));
    listen(dom.staffCreateCancel, 'click', () => {
      resetStaffCreateDraft(); setStaffCreateOpen(false, true); drafts.touch(); updateDirtyState();
    });
    listen(dom.staffCreateForm, 'keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault(); event.stopPropagation(); setStaffCreateOpen(false, true);
    });
    listen(dom.staffShowInactive, 'change', updateStaffVisibility);
    listen(dom.staffAuditHistory, 'click', () => {
      if (disposed || !state.visible || state.activePanel !== 'staff' || !state.staff) return;
      onStaffAuditHistory(scopedStaffOrganizationId(), { ownerKey: actorKey(state.staff) });
    });
    listen(dom.saveLogo, 'click', () => saveLogo(false));
    listen(dom.clearLogo, 'click', () => isSystem() ? saveLogo(true) : stageLogoReset());
    listen(dom.postmarkToken, 'input', event => {
      if (event.target.value) {
        dom.clearPostmarkToken.checked = false;
        renderPostmarkTokenStatus();
      }
    });
    listen(dom.clearPostmarkToken, 'change', event => {
      if (event.target.checked) dom.postmarkToken.value = '';
      renderPostmarkTokenStatus();
    });
  }

  function isReady() {
    return Boolean(state.data && String(state.data.orgId) === String(state.scope) && state.organizationsReady &&
      !state.settingsRefreshRequired && !state.conflict && !state.awaitingReload && !state.loading);
  }

  async function activate(panel = state.activePanel) {
    if (disposed || !state.staff || state.staff.role === 'staff') return;
    const entering = !state.visible;
    if (entering) dom.scroller.scrollTop = 0;
    state.visible = true;
    activatePanel(panel);
    populateScopeOptions();
    if (entering && state.awaitingReloadMutation?.slot === 'administration-staff-mutation' &&
        state.data && String(state.data.orgId) === String(state.scope)) {
      await loadStaffAccess({ discard: true });
    } else if (!state.loading && (!state.data || String(state.data.orgId) !== String(state.scope) ||
        entering && !isDirty() && !isReady())) await load();
    else configureScopedFields();
  }

  function suspend() {
    if (disposed) return false;
    if (state.pendingMutation || state.outcomeUncertain) return false;
    retireCopyAttempt();
    closeResetActions();
    closeResetChooser();
    state.visible = false;
    // The catalog may remain usable, but each new visit needs its own snapshot.
    state.settingsRefreshRequired = true;
    clearGlobalNotification?.();
    clearSettingsValidation();
    emailTest.invalidate();
    placeholders.clear(); patronPlaceholders.clear(); suggestionLimitPlaceholders.refresh();
    closeWorkflowPickers();
    placeholders.retireValidationNotice();
    cancelPolarisTest();
    releaseLogoDraft();
    dom.logo.value = '';
    dom.discardLogoDraft.hidden = true;
    renderBrandingPreview();
    cancelSettingsLoad();
    reads.begin('administration-staff-access').abort();
    reads.begin('administration-patron-codes').abort();
    updateDirtyState();
    return true;
  }

  function discardDraft() {
    if (disposed) return false;
    if (state.pendingMutation || state.outcomeUncertain) return false;
    // Cached values discard edits, but cannot resolve a known stale version.
    cancelSettingsLoad();
    if (state.data) populate(state.data, { preserveCommonAuthorsFocus: true });
    return true;
  }

  return {
    dispose() { if (disposed) return; cancelSettingsOperations(); emailTest.dispose(); releaseLogoDraft(); disposed = true; events.abort(); drafts.dispose(); domainEditors.dispose(); },
    bind,
    setStaff,
    signedOut,
    activate,
    activatePanel,
    suspend,
    prepareScope,
    discardDraft,
    load,
    isDirty,
    hasPendingMutation: () => Boolean(state.pendingMutation),
    hasUnconfirmedOutcome: () => state.outcomeUncertain,
    reportBlocked(message) {
      const operation = state.pendingMutation || state.unconfirmedMutation;
      const clear = announce(message, 'warning');
      if (operation && typeof clear === 'function') operation.clearDeparture = clear;
    },
    inspectDeparture() {
      const recoveryBlocked = !disposed && !emailTest.retainForDeparture();
      return { owner: drafts, dirty: isDirty(),
        blocked: disposed || Boolean(state.pendingMutation || state.outcomeUncertain) || recoveryBlocked,
        stamp: JSON.stringify([drafts.revision(), controlSnapshot(root, control => !isPickerSearch(control))]),
        message: recoveryBlocked ? 'Restore session storage before leaving the unresolved test email.' : state.outcomeUncertain
          ? uncertainDeparture('navigating away')
          : 'Wait for the settings change to finish before navigating away.',
        confirmMessage: 'Discard unsaved settings changes and navigate away?' };
    },
    currentScope: () => state.scope,
    isReady,
    currentPanel: () => state.activePanel
  };
}
