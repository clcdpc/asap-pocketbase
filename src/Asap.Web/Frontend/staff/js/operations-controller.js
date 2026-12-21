import { authorizedJson, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { element, commandButton, text, dateTime } from './ui.js';
import { unconfirmedResponseError } from './mutation-outcome.js';
import { actorKey } from './session-identity.js';
import { byDisplayLabel } from './display-order.js';
import { createEmailTestController, emailTestStatusMessage, emailRowVersionBytes, emailObservationsConflict, emailVersionConflict,
  hasConfirmedEmailTestResult, utcTimestampKey } from './email-test.js';
import { createAdministrationAudit } from './administration-audit.js';
import { createEmailHistory, requireEmailHistoryPage } from './email-history.js';
import { organizationCatalogRows, isLibraryOrganization } from './settings-organization-catalog.js';

const manualWorkflow = '/api/asap/staff/workflow/manual-runs';
const legacyWorkflow = '/api/asap/staff/workflow/run-now';
const operationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function createOperationsController({ root, sessionIdentity, announce, onScopeChange, onOpenRequest, currentEntry,
  onReceipt, clearReceipt, onRouteChange = () => {}, request = authorizedJson }) {
  const state = { operationsScope: 'all', emailTestScope: '1', readinessScope: 'all', section: 'workflow', operationMutation: null };
  const reads = createLatestLoad();
  const events = new window.AbortController();
  let active = false;
  let disposed = false;
  let initialActionContext = true;
  let queueRevision = 0;
  let libraries = [], staffOwner = null, emailReconciliation = null, testSnapshot = null;
  const dom = {
    operationsScopeField: root.querySelector('#operations-scope-field'),
    operationsScope: root.querySelector('#operations-scope'),
    runWorkflowNow: root.querySelector('#run-workflow-now'),
    runWeeklyNow: root.querySelector('#run-weekly-now'),
    sendTestEmail: root.querySelector('#send-test-email'),
    refreshOperations: root.querySelector('#refresh-operations'),
    queueProgressTable: root.querySelector('#queue-progress-table'),
    emailOperationsTable: root.querySelector('#email-operations-table'),
    outcome: root.querySelector('#operations-outcome'),
    emailTestScope: root.querySelector('#email-test-scope'),
    emailTestScopeField: root.querySelector('#email-test-scope-field'),
  };
  const audit = createAdministrationAudit({ root, sessionIdentity, request, onRouteChange: options => onRouteChange(currentRoute(), options) });
  const emailHistory = createEmailHistory({ root, sessionIdentity, request, onOpenRequest, currentEntry, selectSnapshot: listed => {
    const row = currentEmailSnapshot(listed);
    return row.canRetry && !hasReviewScope(emailRowScope(row), sessionIdentity.preferences()) ? { ...row, canRetry: false } : row;
  },
    onRows: rows => {
      const reference = retryReference(state.operationMutation);
      if (reference) observeRetryEvidence(rows.find(row => row.id === reference));
    },
    onRetry: retryEmail, isVisible: () => state.section === 'email',
    onInvalidate: () => {
      if (state.operationMutation?.reviewEvidence) {
        clearReview(state.operationMutation);
        updateOperationControls();
      }
    },
    onRouteChange: options => routeChanged(options) });
  const sectionTabs = [...root.querySelectorAll('[data-operations-section]')];
  function currentRoute() { return { section: state.section, emailScope: emailHistory.route().scope,
    email: emailHistory.route(), testScope: state.emailTestScope, runScope: state.operationsScope, audit: audit.route() }; }
  function routeChanged(options) { onRouteChange(currentRoute(), options); }
  function acceptReadinessScope(scope) {
    if (state.readinessScope === scope) return;
    state.readinessScope = scope;
    onScopeChange();
  }
  function selectSection(section, { focus = false, write = true } = {}) {
    const selected = ['workflow', 'email', 'audit'].includes(section) ? section : 'workflow';
    if (state.section === 'audit' && selected !== 'audit') audit.deactivate();
    if (state.section === 'email' && selected !== 'email') emailHistory.closeDetail(false);
    state.section = selected;
    for (const tab of sectionTabs) {
      const chosen = tab.dataset.operationsSection === selected;
      tab.setAttribute('aria-selected', String(chosen)); tab.tabIndex = chosen ? 0 : -1;
      root.querySelector(`#${tab.getAttribute('aria-controls')}`).hidden = !chosen;
      if (chosen && focus) tab.focus();
    }
    if (selected === 'audit' && active) audit.activate();
    if (write) { routeChanged(); emailHistory.acceptPush(); }
  }
  const emailTest = createEmailTestController({ root: root.querySelector('#operations-email-test'), request,
    onSubmitted: () => loadOperations({ silent: true }),
    onObservation: observeRetryEvidence,
    focusRecovery: () => (dom.refreshOperations.disabled ? dom.emailOperationsTable : dom.refreshOperations).focus(),
    context: () => ({ ownerKey: sessionIdentity.actor()?.key, version: sessionIdentity.preferences()?.version,
      organizationId: Number(state.emailTestScope),
      active: active && !disposed, ready: Boolean(sessionIdentity.actor()), dirty: false,
      reconciling: Boolean(emailReconciliation && sessionIdentity.isCurrent(emailReconciliation.owner) &&
        emailReconciliation.scope === state.emailTestScope && !emailReconciliation.signal.aborted),
      blocked: Boolean(state.operationMutation) }) });

  function setLibraries(organizations) {
      if (disposed) return;
      const previousLibraries = libraries;
      libraries = Array.isArray(organizations)
        ? byDisplayLabel(organizations.filter(item => Number(item?.id) > 1 && typeof item.name === 'string'))
        : [];
      const retained = state.operationMutation;
      const knownScopes = new Set(['all', ...libraries.map(item => String(item.id))]);
      const membershipChanged = previousLibraries.length !== libraries.length || previousLibraries.some(item => !knownScopes.has(String(item.id)));
      if (retained?.reviewEvidence && (!hasReviewScope(retained.reviewEvidence.scope, retained.owner) ||
          retained.scope === 'all' && membershipChanged)) {
        clearReview(retained);
        updateOperationControls();
      }
      const operationScope = sessionIdentity.preferences()?.role === 'super_admin'
        ? state.operationsScope
        : String(sessionIdentity.preferences()?.organizationId);
      const reconciledScope = knownScopes.has(String(operationScope)) ? String(operationScope) : 'all';
      dom.operationsScope.replaceChildren(element('option', { value: 'all', text: 'All libraries' }));
      for (const organization of libraries) {
        dom.operationsScope.append(element('option', {
          value: organization.id,
          text: organization.name || organization.displayName || String(organization.id)
        }));
      }
      dom.operationsScope.value = reconciledScope;
      const changed = state.operationsScope !== reconciledScope;
      state.operationsScope = reconciledScope;
      populateTestScopes();
      if (changed) { clearOperations(); acceptReadinessScope(state.operationsScope); }
      else if (membershipChanged) {
        if (retained?.path.endsWith('/retry') && !hasReviewScope(retained.scope, retained.owner)) {
          emailHistory.invalidate('The library changed. Refresh Operations before retrying.');
        } else {
          emailHistory.render();
        }
      }
    }

  function populateTestScopes() {
    const staff = sessionIdentity.preferences();
    dom.emailTestScope.replaceChildren(...(staff?.role === 'super_admin'
      ? [element('option', { value: '1', text: 'System' })]
      : [element('option', { value: String(staff?.organizationId || ''), text: 'My library' })]));
    for (const library of libraries.filter(item => staff?.role === 'super_admin')) dom.emailTestScope.append(element('option', { value: library.id, text: library.name }));
    if (![...dom.emailTestScope.options].some(item => item.value === state.emailTestScope)) {
      dom.emailTestScope.append(element('option', { value: state.emailTestScope, text: `Selected library ${state.emailTestScope}` }));
    }
    dom.emailTestScope.value = state.emailTestScope;
  }

  function setStaff(staff) {
    if (disposed) return;
    if (staff && sessionIdentity.sameSession(staffOwner, staff) && sessionIdentity.isCurrent(staff)) {
      staffOwner = staff; updateOperationControls(); return;
    }
    staffOwner = staff;
    libraries = [];
    reads.begin('operations').abort();
    clearOperations();
    state.operationMutation = null;
    state.operationsScope = staff?.role === 'super_admin' ? 'all' : String(staff?.organizationId || 'all');
    state.emailTestScope = String(staff?.role === 'super_admin' ? 1 : staff?.organizationId || 1);
    state.readinessScope = state.operationsScope; initialActionContext = true;
    testSnapshot = null; emailReconciliation = null;
    audit.setStaff(staff);
    emailHistory.setStaff(staff);
    dom.emailTestScopeField.hidden = staff?.role !== 'super_admin';
    populateTestScopes();
    dom.operationsScopeField.hidden = staff?.role !== 'super_admin';
    dom.operationsScope.replaceChildren(element('option', { value: state.operationsScope,
      text: staff?.role === 'super_admin' ? 'All libraries' : 'My library' }));
    dom.operationsScope.value = state.operationsScope;
    if (staff && sessionIdentity.isCurrent(staff)) {
      try {
        readOperationJournal(staff);
      } catch { /* Invalid recovery cannot authorize dispatch. */ }
    }
    updateOperationControls();
  }

  function operationsQuery(scope = state.operationsScope) {
    return scope && scope !== 'all' ? `?organizationId=${scope === 'system' ? '1' : encodeURIComponent(scope)}` : '';
  }

  function clearOperations() {
    queueRevision++;
    dom.queueProgressTable.replaceChildren(element('p', { text: 'Queue progress has not been loaded for this context.' }));
    emailHistory.invalidate();
  }

  function captureOperation(value) {
    const operation = { uncertain: false, outcome: 'pending' };
    for (const key of ['path', 'message', 'scope', 'operationId', 'storageKey', 'actorKey', 'workflowReplay']) {
      Object.defineProperty(operation, key, { value: value[key], enumerable: true });
    }
    Object.defineProperty(operation, 'body', { value: value.body ? Object.freeze({ ...value.body }) : value.body, enumerable: true });
    Object.defineProperty(operation, 'owner', { value: sessionIdentity.preferences() });
    Object.defineProperty(operation, 'reviewEvidence', { value: null, writable: true });
    Object.defineProperty(operation, 'storageValue', { value: value.storageValue, writable: true });
    Object.defineProperty(operation, 'reviewedEmail', { value: value.reviewedEmail, writable: true });
    Object.defineProperty(operation, 'waitingForJournal', { value: false, writable: true });
    Object.defineProperty(operation, 'inFlight', { value: false, writable: true });
    Object.defineProperty(operation, 'journalWriteFailed', { value: false, writable: true });
    Object.defineProperty(operation, 'settlementReview', { value: null, writable: true });
    return operation;
  }

  function clearReview(operation) {
    if (!operation) return;
    operation.reviewEvidence = null;
  }

  function supportsRecovery(operation) {
    return operation.path === manualWorkflow ? operation.workflowReplay === true :
      operation.path !== legacyWorkflow && !operation.path.endsWith('?force=false');
  }

  function rowRetryAvailable(operation, listed) {
    if (!operation.path.endsWith('/retry')) return true;
    const row = listed && currentEmailSnapshot(listed);
    return row?.status === 'failed' && row.canRetry === true && row.version === operation.body.version;
  }

  function retryObservationsConflict(row, previous) {
    return emailObservationsConflict(row, previous) || row.organizationId !== previous.organizationId ||
      utcTimestampKey(row.sentUtc) !== utcTimestampKey(previous.sentUtc) ||
      (row.suppressionReason ?? null) !== (previous.suppressionReason ?? null);
  }

  function reconcileRetriedRow(operation, exact, visible, scoped) {
    const observations = [exact, visible, scoped].filter(Boolean);
    const version = row => emailRowVersionBytes(row.version);
    if (observations.some(row => row.organizationId !== exact.organizationId || version(row) === null)) {
      throw new Error('Email history returned an unreadable retry result. Refresh Operations to try again.');
    }
    const latest = observations.reduce((newest, row) => version(row) > version(newest) ? row : newest);
    const matching = observations.filter(row => row.version === latest.version);
    const row = latest === exact && matching.every(row => row.canRetry === true) ? exact : { ...latest, canRetry: false };
    const remembered = rememberEmailReview(operation, latest, matching.some(row => retryObservationsConflict(row, latest)));
    if (!matchesRememberedReview(row, remembered)) {
      if (row.canRetry && remembered.retryDeniedAt !== undefined && !remembered.conflict && row.version === remembered.version &&
          !retryObservationsConflict(row, remembered)) {
        throw new Error('Email history has not confirmed that retry is available again. Refresh Operations to try again.');
      }
      throw new Error(latest.version === remembered.version
        ? 'Email history disagrees about the original retry. Refresh Operations to review it again.'
        : 'Email history is older than the last reviewed result. Refresh Operations to try again.');
    }
    return row;
  }

  function retryReference(operation) {
    return operation?.path.endsWith('/retry') ? operation.path.split('/').at(-2) : null;
  }

  function retainRetryRevocation(operation, row, conflict = false) {
    if (!row || row.id !== retryReference(operation) ||
        operation.scope !== 'all' && emailRowScope(row) !== operation.scope) return;
    const version = emailRowVersionBytes(row.version), submitted = emailRowVersionBytes(operation.body.version);
    if (version === null || submitted === null || version < submitted) return;
    // Partial reads can revoke approval. They can't establish fresh approval.
    const contradictory = row.status !== 'failed' || row.lastErrorCode !== 'mail_not_configured';
    if (conflict || version > submitted || contradictory || row.canRetry === false) {
      rememberEmailReview(operation, row, conflict || version === submitted && contradictory);
    }
  }

  function observeRetryEvidence(row, conflict = false) {
    const operation = state.operationMutation;
    if (!row || !operation || !sessionIdentity.isCurrent(operation.owner) ||
        operation.scope === 'all' && !hasReviewScope(emailRowScope(row), operation.owner)) return;
    try {
      retainRetryRevocation(operation, row, conflict);
    } finally {
      if (operation.reviewEvidence && !matchesRememberedReview(operation.reviewEvidence.row, operation.reviewedEmail)) {
        clearReview(operation);
        updateOperationControls();
      } else if (operation.journalWriteFailed) {
        updateOperationControls();
      }
    }
  }

  function hasCurrentReview(operation, dispatchReview = null) {
    const evidence = operation?.reviewEvidence;
    return active && !disposed && operation === state.operationMutation && evidence && !operation.journalWriteFailed &&
      (operation.uncertain || dispatchReview === evidence) && supportsRecovery(operation) &&
      evidence.operation === operation && evidence.queueRevision === queueRevision && emailHistory.isReviewCurrent(evidence.historyRevision) &&
      operation.actorKey === sessionIdentity.actor()?.key && hasReviewScope(evidence.scope, operation.owner) &&
      evidence.actorKey === operation.actorKey && sessionIdentity.isCurrent(operation.owner) && sessionIdentity.isCurrent(evidence.owner) &&
      matchesRememberedReview(evidence.row, operation.reviewedEmail);
  }

  function canRetry(operation, dispatchReview = null) {
    return hasCurrentReview(operation, dispatchReview) &&
      (!operation.waitingForJournal || operation.path === '/api/asap/staff/email-operations/test') &&
      rowRetryAvailable(operation, operation.reviewEvidence.row);
  }

  function reviewedNewerEmail(operation) {
    const evidence = operation?.reviewEvidence;
    if (!operation?.path.endsWith('/retry') || !hasCurrentReview(operation) || !evidence.row) return null;
    const row = currentEmailSnapshot(evidence.row);
    const submitted = emailRowVersionBytes(operation.body.version), current = emailRowVersionBytes(row.version);
    return row.id === operation.path.split('/').at(-2) && !row[emailVersionConflict] &&
      current !== null && submitted !== null && current > submitted ? row : null;
  }

  function hasReviewScope(scope, owner) {
    return owner.role === 'super_admin'
      ? scope === 'all' || scope === 'system' || libraries.some(item => String(item.id) === scope)
      : scope === String(owner.organizationId);
  }

  function emailRowScope(row) {
    if (!isInt32(row?.organizationId) || row.organizationId < 1) return null;
    return row.organizationId === 1 ? 'system' : String(row.organizationId);
  }

  async function readHistoryPage(query, scope, signal) {
    const data = await request(`/api/asap/staff/email-operations${query}`, { signal });
    return requireEmailHistoryPage(data, scope, 1, new URLSearchParams(query));
  }

  async function readQueue(scope, signal) {
    const data = await request(`/api/asap/staff/workflow/queues${operationsQuery(scope)}`, { signal });
    const expected = scope === 'all' || scope === 'system' ? 1 : Number(scope);
    if (data?.scopeOrganizationId !== expected || !Array.isArray(data.items) ||
        data.items.some(item => item?.scopeOrganizationId !== expected)) {
      throw new Error('Queue progress did not identify the requested scope. Refresh Operations to try again.');
    }
    return data;
  }

  function supportedOperation(value) {
    if (!value || !operationIdPattern.test(value.operationId || '') ||
        typeof value.message !== 'string' || !value.message || typeof value.path !== 'string' ||
        !(value.scope === 'all' || value.scope === 'system' && value.path.endsWith('/retry') ||
          /^[1-9]\d{0,9}$/.test(value.scope) && Number(value.scope) > 1 && Number(value.scope) <= 2147483647)) return false;
    if (!/^\/api\/asap\/staff\/(workflow\/(manual-runs|run-now|weekly-summary\/run-now\?force=(true|false))|email-operations\/(test|[1-9]\d*\/retry))$/.test(value.path)) return false;
    return value.path.endsWith('/retry')
      ? typeof value.body?.version === 'string' && Boolean(value.body.version) && Object.keys(value.body).length === 1
      : value.body === undefined || value.body === null;
  }

  function hasNonemptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function isInt32(value) {
    return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
  }

  function isCanonicalPositiveInt64Id(value) {
    return typeof value === 'string' && /^[1-9]\d*$/.test(value) &&
      (value.length < 19 || value.length === 19 && value <= '9223372036854775807');
  }

  function hasConfirmedResult(result, operation) {
    const path = operation.path;
    if (path.startsWith('/api/asap/staff/workflow/')) {
      const expectedOrganizationId = operation.scope === 'all' ? 1 : Number(operation.scope);
      if (result?.code !== 'queued' || !hasNonemptyString(result.jobId) ||
          !isInt32(result.organizationId) || result.organizationId !== expectedOrganizationId) return false;
      if (path.endsWith('?force=true')) {
        return typeof result.manualRunId === 'string' &&
           operationIdPattern.test(result.manualRunId) &&
          result.manualRunId === operation.operationId;
      }
      if (path === manualWorkflow) return result.operationId === operation.operationId;
      return true;
    }

    const retry = path.match(/^\/api\/asap\/staff\/email-operations\/([1-9]\d*)\/retry$/);
    if (path === '/api/asap/staff/email-operations/test') return hasConfirmedEmailTestResult(result, operation.operationId);
    const data = result?.data;
    if (!retry || result?.code !== 'queued' || Array.isArray(data) ||
        !isCanonicalPositiveInt64Id(data?.id) || data.id !== retry[1]) return false;
    const acknowledged = emailRowVersionBytes(data.version);
    const submitted = emailRowVersionBytes(operation.body.version);
    return acknowledged !== null && submitted !== null && acknowledged > submitted &&
      typeof data.dispatchDelayed === 'boolean' && !Object.hasOwn(data, 'replayed') && !Object.hasOwn(data, 'status');
  }

  function operationStorageKey(staff = sessionIdentity.preferences()) {
    return `asap.staff.operation.${staff?.tenantId || ''}.${staff?.id || ''}.${encodeURIComponent(actorKey(staff) || '')}`;
  }

  function readOperationJournal(staff, { returning = false } = {}) {
    const key = operationStorageKey(staff);
    const raw = window.sessionStorage.getItem(key), retained = JSON.parse(raw);
    const current = state.operationMutation;
    const receipts = operationReceipts(retained);
    const settled = isTerminalJournal(retained, receipts);
    const sameDispatch = sameOperationDispatch(raw, current?.storageValue);
    if (current?.storageKey === key && receipts.some(receipt => receiptId(receipt) === current.operationId)) {
      clearReceipt(current);
      state.operationMutation = null;
    } else if (current?.storageKey === key && current.settlement &&
        (raw === null || sameDispatch || settled || canArchiveWithPending(current, retained))) {
      if (clearOperation(current)) {
        clearReceipt(current);
        return state.operationMutation?.storageValue ?? null;
      }
      if (current.settlement) return raw;
    }
    // Keep reviewing the older command on a restored page. The journal still fences dispatch.
    if (current?.storageKey === key && current === state.operationMutation && (current.uncertain || current.inFlight) &&
        (returning || current.waitingForJournal)) {
      current.waitingForJournal = canArchiveWithPending(current, retained);
      if (current.waitingForJournal) {
        const deferred = deferredOperations(retained);
        const entry = deferred.find(entry => entry.operationId === current.operationId);
        if (!entry) {
          retainOperationJournal(current, { ...retained, deferred: [...deferred, operationRecord(current)] });
        } else {
          persistEmailReview(current, retained, entry);
        }
        return raw;
      }
      if (raw === null || settled) {
        const restored = retainOperationJournal(current, withJournal(operationRecord(current), receipts, []));
        current.storageValue = restored;
        return restored;
      }
      if (sameDispatch) persistEmailReview(current, retained, retained);
    }
    if (raw !== null && !sameDispatch && supportedOperation(retained) && retained.actorKey === sessionIdentity.actor()?.key) {
      const replacesAttempt = current?.storageKey === key && current.operationId === retained.operationId;
      if (replacesAttempt) persistEmailReview(current, retained, retained);
      state.operationMutation = captureOperation({ ...retained, storageKey: key, storageValue: raw,
        reviewedEmail: replacesAttempt ? current.reviewedEmail : retained.reviewedEmail });
      state.operationMutation.uncertain = true;
    }
    return settled ? null : raw;
  }

  function inspectDeparture() {
    const operation = state.operationMutation;
    if (!disposed && operation && sessionIdentity.isCurrent(operation.owner) &&
        (operation.uncertain || operation.inFlight || operation.settlement || operation.journalWriteFailed)) {
      const wasBlocked = operation.journalWriteFailed;
      try {
        readOperationJournal(operation.owner, { returning: true });
        const raw = window.sessionStorage.getItem(operation.storageKey), journal = JSON.parse(raw);
        const replacement = state.operationMutation;
        operation.journalWriteFailed = !(journalEntry(operation, raw, journal) ||
          replacement !== operation && replacement?.operationId === operation.operationId ||
          operationReceipts(journal).some(receipt => receiptId(receipt) === operation.operationId));
      } catch {
        operation.journalWriteFailed = true;
      }
      if (wasBlocked !== operation.journalWriteFailed || operation !== state.operationMutation) updateOperationControls();
    }
    const blocked = Boolean(operation?.journalWriteFailed && operation === state.operationMutation);
    return { owner: active ? state.operationsScope : null, dirty: false,
      blocked: disposed || blocked || active && !emailTest.retainForDeparture(),
      message: blocked ? 'Restore session storage and refresh Operations before leaving the unresolved command.'
        : 'Restore session storage before leaving the unresolved test email.' };
  }

  const receiptId = receipt => typeof receipt === 'string' ? receipt : receipt?.operationId;
  function operationReceipts(value) {
    const receipts = typeof value === 'string' ? [value] : Array.isArray(value) ? value : value?.receipts;
    return Array.isArray(receipts) ? receipts.filter(receipt => operationIdPattern.test(receiptId(receipt) || '')) : [];
  }
  function isTerminalJournal(value, receipts) {
    return typeof value === 'string' ? receipts.length === 1
      : Array.isArray(value) && receipts.length > 0 && receipts.length === value.length;
  }
  function deferredOperations(value) {
    const receipts = operationReceipts(value);
    return Array.isArray(value?.deferred) ? value.deferred.filter(entry => supportedOperation(entry) &&
      entry.actorKey === value.actorKey && entry.operationId !== value.operationId &&
      !receipts.some(saved => receiptId(saved) === entry.operationId)) : [];
  }
  function withJournal(record, receipts, deferred) {
    return { ...record, receipts: receipts.length ? receipts : undefined, deferred: deferred.length ? deferred : undefined };
  }
  function operationRecord(operation) {
    const { receipts, deferred, ...record } = JSON.parse(operation.storageValue);
    return { ...record, reviewedEmail: operation.reviewedEmail };
  }
  function retainOperationJournal(operation, value) {
    const raw = JSON.stringify(value);
    try {
      window.sessionStorage.setItem(operation.storageKey, raw);
      operation.journalWriteFailed = false;
      return raw;
    } catch (error) {
      operation.journalWriteFailed = true;
      throw error;
    }
  }

  function matchesRememberedReview(row, remembered) {
    if (!row || !remembered) return true;
    const version = emailRowVersionBytes(row.version), previousVersion = emailRowVersionBytes(remembered.version);
    const denialVersion = emailRowVersionBytes(remembered.retryDeniedAt), scopeVersion = emailRowVersionBytes(row.organizationVersion);
    const eligibilityCurrent = row.canRetry !== true || remembered.retryDeniedAt === undefined ||
      denialVersion !== null && scopeVersion !== null && scopeVersion > denialVersion;
    return previousVersion === null || version !== null && (version > previousVersion ||
      version === previousVersion && !remembered.conflict && eligibilityCurrent && !retryObservationsConflict(row, remembered));
  }
  function journalEntry(operation, raw, retained) {
    const ownsDispatch = sameOperationDispatch(raw, operation.storageValue);
    if (ownsDispatch) return retained;
    const recordId = JSON.parse(operation.storageValue)?.recordId;
    return deferredOperations(retained).find(entry => entry.operationId === operation.operationId && entry.recordId === recordId);
  }
  function mergeEmailReview(previous, next) {
    const previousVersion = emailRowVersionBytes(previous?.version), nextVersion = emailRowVersionBytes(next?.version);
    if (nextVersion === null || previousVersion !== null && nextVersion < previousVersion) return previous;
    if (previousVersion === null || nextVersion > previousVersion) return next;
    if (previous.conflict) return previous;
    if (next.conflict || retryObservationsConflict(next, previous) || retryObservationsConflict(previous, next)) {
      return { ...previous, conflict: true };
    }
    if (next.retryDeniedAt !== undefined && (previous.retryDeniedAt === undefined || next.retryDeniedAt === null ||
        previous.retryDeniedAt !== null && emailRowVersionBytes(next.retryDeniedAt) > emailRowVersionBytes(previous.retryDeniedAt))) {
      return { ...previous, retryDeniedAt: next.retryDeniedAt };
    }
    return previous;
  }
  function persistEmailReview(operation, retained, entry) {
    operation.reviewedEmail = mergeEmailReview(entry.reviewedEmail, operation.reviewedEmail);
    if (JSON.stringify(operation.reviewedEmail) !== JSON.stringify(entry.reviewedEmail)) {
      if (entry === retained) {
        retainOperationJournal(operation, { ...retained, reviewedEmail: operation.reviewedEmail });
      } else {
        const updated = deferredOperations(retained).map(item => item === entry ? { ...entry, reviewedEmail: operation.reviewedEmail } : item);
        retainOperationJournal(operation, { ...retained, deferred: updated });
      }
    }
    operation.journalWriteFailed = false;
  }
  function rememberEmailReview(operation, row, conflict = false) {
    const { version, organizationId, status, lastErrorCode, deliveryMode, sentUtc, suppressionReason } = row;
    // A library can lose eligibility without changing the email row.
    const organizationVersion = emailRowVersionBytes(row.organizationVersion) === null ? null : row.organizationVersion;
    const retryDeniedAt = row.canRetry === false && version === operation.body.version
      ? organizationVersion : undefined;
    const observed = { version, organizationId, status, lastErrorCode, deliveryMode, sentUtc, suppressionReason,
      conflict: conflict || undefined, retryDeniedAt };
    operation.reviewedEmail = mergeEmailReview(operation.reviewedEmail, observed);
    try {
      const raw = window.sessionStorage.getItem(operation.storageKey), retained = JSON.parse(raw);
      const entry = journalEntry(operation, raw, retained);
      if (entry) persistEmailReview(operation, retained, entry);
    } catch (error) {
      operation.journalWriteFailed = true;
      throw error;
    }
    return operation.reviewedEmail;
  }

  function sameOperationDispatch(raw, original) {
    if (raw === original) return true;
    if (!raw || !original) return false;
    const { receipts, reviewedEmail, deferred, ...pending } = JSON.parse(raw) ?? {};
    const previous = JSON.parse(original) ?? {};
    if (!pending.operationId || previous.recordId !== pending.recordId) return false;
    delete previous.receipts;
    delete previous.reviewedEmail;
    delete previous.deferred;
    // Review evidence and deferred commands never change dispatch ownership.
    return JSON.stringify(pending) === JSON.stringify(previous) &&
      !operationReceipts({ receipts }).some(receipt => receiptId(receipt) === pending.operationId);
  }
  function canArchiveWithPending(operation, retained) {
    return supportedOperation(retained) && retained.actorKey === operation.actorKey && retained.operationId !== operation.operationId;
  }

  function clearOperation(operation, receipt = operation.settlement || operation.operationId) {
    operation.settlement = receipt;
    try {
      const raw = window.sessionStorage.getItem(operation.storageKey), retained = JSON.parse(raw);
      const receipts = operationReceipts(retained);
      const deferred = deferredOperations(retained).filter(entry => entry.operationId !== operation.operationId);
      const alreadySaved = receipts.some(saved => receiptId(saved) === operation.operationId);
      const reviewed = operation.settlementReview;
      if (!alreadySaved && reviewed && (!matchesRememberedReview(reviewed, operation.reviewedEmail) ||
          !matchesRememberedReview(reviewed, journalEntry(operation, raw, retained)?.reviewedEmail))) {
        operation.settlement = null;
        operation.settlementReview = null;
        clearReview(operation);
        if (!disposed && active && sessionIdentity.isCurrent(operation.owner)) {
          announce('Email history changed. Refresh Operations to review the original retry again.', 'warning');
        }
        return false;
      }
      if (raw !== null && !sameOperationDispatch(raw, operation.storageValue) && !isTerminalJournal(retained, receipts)) {
        const canArchive = canArchiveWithPending(operation, retained);
        if (canArchive && !alreadySaved) {
          receipts.push(receipt);
          window.sessionStorage.setItem(operation.storageKey, JSON.stringify(withJournal(retained, receipts, deferred)));
        }
        if (!disposed && sessionIdentity.isCurrent(operation.owner) && supportedOperation(retained) && retained.actorKey === operation.actorKey) {
          if (state.operationMutation === operation) state.operationMutation = null;
          readOperationJournal(operation.owner);
        }
        return canArchive || alreadySaved;
      }
      if (!alreadySaved) {
        receipts.push(receipt);
        const [next, ...remaining] = deferred;
        const settled = receipts.length === 1 && typeof receipt === 'string' ? receipt : receipts;
        window.sessionStorage.setItem(operation.storageKey, JSON.stringify(next ? withJournal(next, receipts, remaining) : settled));
        if (next && state.operationMutation === operation) {
          state.operationMutation = null;
          if (!disposed && sessionIdentity.isCurrent(operation.owner)) readOperationJournal(operation.owner);
        }
      }
    } catch {
      // Keep the known settlement until a later refresh can write its receipt.
      return false;
    }
    if (state.operationMutation === operation) state.operationMutation = null;
    return true;
  }

  function updateOperationControls() {
    if (disposed) return;
    const operation = state.operationMutation;
    const locked = Boolean(operation);
    for (const control of [dom.runWorkflowNow, dom.runWeeklyNow,
      dom.operationsScope, dom.emailTestScope]) control.disabled = locked;
    emailHistory.setBlocked(locked);
    emailTest.sync();
    const notice = dom.outcome;
    notice.hidden = !operation?.uncertain && !operation?.settlement && !operation?.journalWriteFailed;
    notice.replaceChildren();
    if (operation?.journalWriteFailed) {
      notice.append(element('p', { text: 'The original operation could not be saved. Keep this page open, restore session storage, and refresh Operations.' }));
      return;
    }
    if (operation?.settlement) {
      notice.append(element('p', { text: 'The operation has been reviewed. Restore session storage and refresh Operations to save its receipt.' }));
      return;
    }
    if (!operation?.uncertain) return;
    const evidence = operation.reviewEvidence;
    const observed = evidence?.row && currentEmailSnapshot(evidence.row);
    const recovery = evidence && !rowRetryAvailable(operation, evidence.row)
      ? (observed ? `Email ${observed.id} is ${observed.status}. Its recorded version is no longer eligible for retry.` : 'The original email row was unavailable for review.')
      : supportsRecovery(operation) ? 'Refresh Operations to review current work.' :
      'This older command cannot be retried safely. Ask an administrator to verify the original run.';
    notice.append(element('p', { text: `${operation.message} outcome is unconfirmed. ${recovery} A new operation remains blocked.` }));
    if (canRetry(operation)) {
      notice.append(operation.path === '/api/asap/staff/email-operations/test'
        ? commandButton('Review test email status', 'refresh', () => void reviewLegacyEmailTest(operation))
        : commandButton('Retry same operation', 'refresh', () => runOperation(operation.path, operation.message, operation)));
    } else if (reviewedNewerEmail(operation)) {
      notice.append(commandButton('Acknowledge newer email status', 'refresh', event => {
        if (operation.reviewEvidence !== evidence) return;
        const row = reviewedNewerEmail(operation);
        if (!row) return;
        const restoreFocus = document.activeElement === event.currentTarget;
        const receipt = { operationId: operation.operationId, emailId: row.id, submittedVersion: operation.body.version,
          observedVersion: row.version, status: row.status };
        operation.settlementReview = row;
        const saved = clearOperation(operation, receipt);
        updateOperationControls();
        if (restoreFocus) dom.refreshOperations.focus();
        if (saved) {
          clearReceipt(operation);
          announce(`Email ${row.id} is ${row.status}. Its previous retry outcome remains unconfirmed. The original reference was retained.`, 'warning');
        }
      }));
    }
  }

  async function reviewLegacyEmailTest(operation) {
    if (!active || !canRetry(operation) || state.operationMutation !== operation) return false;
    const scope = operation.scope === 'all' ? 1 : Number(operation.scope);
    const review = operation.reviewEvidence;
    const isCurrent = () => operation.reviewEvidence === review && canRetry(operation);
    try {
      const row = await emailTest.recover(scope, operation.operationId, isCurrent);
      if (!row || !isCurrent()) return false;
      const saved = clearOperation(operation);
      updateOperationControls();
      if (saved) { clearReceipt(operation); announce(emailTestStatusMessage(row)); }
      return saved;
    } catch (error) {
      if (active && sessionIdentity.isCurrent(operation.owner) && state.operationMutation === operation && !isAbortError(error)) {
        announce('The original test outcome is still unconfirmed. Refresh its status before requesting another test.', 'warning');
      }
      return false;
    }
  }

  function renderOperationsTable(container, columns, rows, emptyText) {
    if (!rows.length) {
      container.replaceChildren(element('p', { className: 'operations-empty', text: emptyText }));
      return;
    }
    const table = element('table');
    const head = element('thead');
    const headerRow = element('tr');
    for (const column of columns) headerRow.append(element('th', { scope: 'col', text: column.label }));
    head.append(headerRow);
    const body = element('tbody');
    for (const row of rows) {
      const tr = element('tr');
      for (const column of columns) {
        const value = column.render ? column.render(row) : element('span', { text: text(row[column.key]) });
        tr.append(element('td', {}, value));
      }
      body.append(tr);
    }
    table.append(head, body);
    container.replaceChildren(table);
  }

  function renderOperations(data) {
    renderOperationsTable(
      dom.queueProgressTable,
      [
        { label: 'Queue', key: 'queueName' },
        { label: 'Cycle watermark', render: row => element('span', { text: row.cycleMaxId === null ? 'None' : String(row.cycleMaxId) }) },
        { label: 'State', render: row => element('span', {
          text: row.cycleMaxId === '0' ? 'Empty' : row.cycleMaxId === null
            ? row.lastOutcomeCode === 'cycle_complete' ? 'Completed' : 'Idle'
            : 'Active'
        }) },
        { label: 'Cursor', render: row => element('span', {
          text: row.lastCreatedUtc ? `${dateTime(row.lastCreatedUtc)} / ${text(row.lastItemId)}` : 'None'
        }) },
        { label: 'Last outcome', render: row => element('span', { text: text(row.lastOutcomeCode, 'Not recorded') }) },
        { label: 'Updated', render: row => element('time', { text: dateTime(row.updatedUtc), datetime: row.updatedUtc }) }
      ],
      data.queue?.items || [],
      'No queue progress has been recorded for this scope.'
    );
  }

  function currentEmailSnapshot(listed) {
    const exact = testSnapshot?.();
    if (!exact) {
      const remembered = emailTest.currentReference();
      return remembered?.id === listed.id && remembered.organizationId === listed.organizationId &&
        (remembered.unconfirmed || emailReconciliation && !emailReconciliation.signal.aborted)
        ? { ...listed, canRetry: false, [emailVersionConflict]: remembered.versionConflict } : listed;
    }
    if (exact.id !== listed.id || exact.organizationId !== listed.organizationId) return listed;
    const selected = testSnapshot(listed);
    if (!selected) return listed;
    if (selected[emailVersionConflict]) return selected;
    const exactVersion = emailRowVersionBytes(selected.version), listedVersion = emailRowVersionBytes(listed.version);
    // Choose a complete snapshot. Fields from an older list must never be
    // merged into newer exact evidence, especially its separate retry proof.
    return exactVersion !== null && (listedVersion === null || exactVersion > listedVersion || emailObservationsConflict(listed, selected))
      ? { ...selected, canRetry: false } : listed;
  }

  async function loadOperations(options = {}) {
    if (disposed || !sessionIdentity.preferences() || (sessionIdentity.preferences().role !== 'admin' && sessionIdentity.preferences().role !== 'super_admin')) return false;
    const owner = sessionIdentity.preferences();
    if (state.operationMutation?.settlement || state.operationMutation?.uncertain || state.operationMutation?.journalWriteFailed) {
      try { readOperationJournal(owner, { returning: true }); } catch { /* Keep the known outcome in memory. */ }
      updateOperationControls();
    }
    const load = reads.begin('operations');
    const reviewedQueueRevision = ++queueRevision;
    const requestedScope = state.operationsScope;
    const requestedTestScope = state.emailTestScope;
    const startingLibraries = libraries;
    let catalogLibraries = startingLibraries, reconciledScope = false;
    const reconciliation = { owner, scope: requestedTestScope, signal: load.signal };
    emailReconciliation = reconciliation;
    emailTest.sync();
    const currentLoad = () => load.isCurrent() && sessionIdentity.isCurrent(owner) &&
      requestedScope === state.operationsScope && requestedTestScope === state.emailTestScope;
    const retained = state.operationMutation;
    const reference = retryReference(retained);
    if (retained?.uncertain) { clearReview(retained); updateOperationControls(); }
    // Only the control being disabled owns this handoff. Background reads must
    // leave unrelated focus alone; a current keyboard refresh returns here only
    // if the user has not moved away while the asynchronous work completes.
    const restoreRefresh = document.activeElement === dom.refreshOperations;
    const focusAnchor = root.querySelector('#operations-title');
    let focusMoved = false;
    const moved = () => { focusMoved = true; };
    if (restoreRefresh) { focusAnchor.focus(); document.addEventListener('focusin', moved); }
    dom.refreshOperations.disabled = true;
    const clearLoading = !options.silent ? announce('Loading operations...') : null;
    try {
      const testRead = options.reconcileTest === false ? Promise.resolve() : emailTest.refresh({ signal: load.signal }).then(snapshot => {
        if (currentLoad()) testSnapshot = snapshot || null;
        return snapshot;
      });
      const emailRead = emailHistory.refresh({ waitFor: testRead });
      const historyRevision = emailHistory.revision();
      // Consume available email evidence before unrelated queue/catalog/audit
      // waits, including failures. Send remains guarded until this pair settles.
      const emailPair = Promise.allSettled([emailRead, testRead]).then(([listed, test]) => {
        if (currentLoad()) {
          emailHistory.render();
          if (emailReconciliation === reconciliation) { emailReconciliation = null; emailTest.sync(); }
        }
        return { listed, test };
      });
      const [queues, catalog, pair] = await Promise.allSettled([
        readQueue(requestedScope, load.signal).catch(error => {
          if (currentLoad()) dom.queueProgressTable.replaceChildren(element('p', { text: 'Queue progress unavailable. Refresh Operations to try again.' }));
          throw error;
        }),
        owner.role === 'super_admin'
          ? request('/api/asap/staff/organizations', { signal: load.signal }).then(response => {
            const rows = organizationCatalogRows(response);
            if (!rows.some(row => row.id === 1)) throw new Error('Missing system organization.');
            if (currentLoad() && libraries === startingLibraries) {
              setLibraries(rows.filter(row => isLibraryOrganization(row) && row.isActive));
              catalogLibraries = libraries;
              reconciledScope = requestedScope !== state.operationsScope;
            }
          }).catch(error => {
            if (currentLoad() && libraries === startingLibraries && !isAbortError(error) && error.status !== 401) {
              libraries = [];
              dom.operationsScope.replaceChildren(element('option', { value: requestedScope, text: 'Library list unavailable' }));
              populateTestScopes();
              emailHistory.render();
              throw new Error('The organization list is unavailable. Refresh Operations to reload authorized libraries.');
            }
            throw error;
          }) : Promise.resolve(null),
        emailPair,
        state.section === 'audit' ? audit.refresh() : Promise.resolve()
      ]);
      if (reconciledScope && load.isCurrent() && sessionIdentity.isCurrent(owner)) return loadOperations(options);
      if (!currentLoad()) return false;
      const visible = reference && emailHistory.visibleRow(reference);
      if (catalog.status === 'rejected') throw catalog.reason;
      if (queues.status === 'rejected') throw queues.reason;
      renderOperations({ queue: queues.value });
      if (pair.status === 'rejected') throw pair.reason;
      const { listed, test } = pair.value;
      if (test.status === 'rejected') throw test.reason;
      if (listed.status === 'fulfilled' && !listed.value && historyRevision === emailHistory.revision() && emailHistory.failure()) throw emailHistory.failure();
      const currentCatalog = libraries === catalogLibraries;
      // Workflow and Email have independent scopes. Each missing read must
      // succeed under the retained command's authority before retry is enabled.
      if (currentCatalog && listed.status === 'fulfilled' && listed.value && emailHistory.revision() === historyRevision &&
          retained?.uncertain && state.operationMutation === retained && sessionIdentity.isCurrent(retained.owner) &&
          retained.actorKey === sessionIdentity.actor().key && hasReviewScope(retained.scope, owner)) {
        const reviewedLibraries = libraries;
        const exact = reference ? (await readHistoryPage(`?scope=${retained.scope}&reference=${reference}`, retained.scope, load.signal)).items[0] : null;
        // Older row retries recorded the aggregate view. The exact row identifies its library.
        const scope = exact ? emailRowScope(exact) : retained.scope;
        const currentReview = () => currentLoad() && state.operationMutation === retained &&
          reviewedLibraries === libraries && emailHistory.isReviewCurrent(historyRevision) && hasReviewScope(scope, owner);
        if (!currentReview()) return false;
        if (exact) retainRetryRevocation(retained, exact);
        const exactQuery = operationsQuery(scope);
        const [scopedQueue, scopedHistory] = await Promise.allSettled([
          scope !== requestedScope && readQueue(scope, load.signal),
          scope !== emailHistory.route().scope ? readHistoryPage(exactQuery, scope, load.signal) : null
        ]);
        if (!currentReview()) return false;
        const scopedRow = exact && scopedHistory.value?.items.find(item => item.id === reference);
        if (scopedRow) retainRetryRevocation(retained, scopedRow);
        if (scopedQueue.status === 'rejected') throw scopedQueue.reason;
        if (scopedHistory.status === 'rejected') throw scopedHistory.reason;
        const row = exact && reconcileRetriedRow(retained, exact, visible, scopedRow);
        retained.reviewEvidence = Object.freeze({ operation: retained, owner, scope, actorKey: retained.actorKey,
          queueRevision: reviewedQueueRevision, historyRevision, row });
        if (retained.path === '/api/asap/staff/email-operations/test') await reviewLegacyEmailTest(retained);
      }
      if (!currentLoad()) return false;
      // Resolve the operation-bound latest observation after every asynchronous
      // read, including audit and retained-command review. A newer poll wins.
      emailHistory.render();
      updateOperationControls();
      return listed.status === 'fulfilled' && (listed.value || historyRevision !== emailHistory.revision() ||
        state.section !== 'email' && emailHistory.hasInvalidFilters() && !retained?.uncertain);
    } catch (error) {
      if (currentLoad() && state.operationMutation?.journalWriteFailed) updateOperationControls();
      if (currentLoad() &&
          !options.silent && !isAbortError(error) && error.status !== 401) {
        announce(error.message || 'Operations could not be loaded.', 'error');
      }
      return false;
    } finally {
      if (emailReconciliation === reconciliation && load.isCurrent()) { emailReconciliation = null; emailTest.sync(); }
      document.removeEventListener('focusin', moved);
      if (typeof clearLoading === 'function') clearLoading();
      if (load.isCurrent()) dom.refreshOperations.disabled = false;
      if (restoreRefresh && !focusMoved && load.isCurrent() && active && sessionIdentity.isCurrent(owner) &&
          document.activeElement === focusAnchor) dom.refreshOperations.focus();
      reads.finish('operations', load.token);
    }
  }

  async function runOperation(path, message, retry = null, body = undefined, scope = state.operationsScope, listedRow = null) {
    if (disposed || !active || !['admin', 'super_admin'].includes(sessionIdentity.preferences()?.role)) return;
    if (retry ? retry !== state.operationMutation || !canRetry(retry) : state.operationMutation) return;
    if (retry && path === '/api/asap/staff/email-operations/test') return reviewLegacyEmailTest(retry);
    const owner = sessionIdentity.preferences();
    const operation = retry || captureOperation({ path, message, scope,
      workflowReplay: path === manualWorkflow || undefined,
      operationId: window.crypto.randomUUID(), storageKey: operationStorageKey(), actorKey: sessionIdentity.actor().key,
      body });
    if (!supportedOperation(operation) || path === legacyWorkflow ||
        path.endsWith('/retry') && emailRowVersionBytes(operation.body?.version) === null) return;
    path = operation.path;
    message = operation.message;
    const dispatchReview = retry?.reviewEvidence;
    const historyRevision = emailHistory.revision();
    try {
      const stored = readOperationJournal(owner);
      if (retry && retry !== state.operationMutation) {
        updateOperationControls();
        return;
      }
      if (stored !== null && !sameOperationDispatch(stored, operation.storageValue)) {
        updateOperationControls();
        announce('Another operation has a recovery record in this tab. Review it before starting new work.', 'warning');
        return;
      }
      const retained = JSON.parse(window.sessionStorage.getItem(operation.storageKey));
      if (retry && !matchesRememberedReview(dispatchReview.row, retained?.reviewedEmail)) {
        clearReview(operation);
        updateOperationControls();
        announce('Email history changed. Refresh Operations before retrying.', 'warning');
        return;
      }
      const raw = JSON.stringify(withJournal({ ...operation, uncertain: false, recordId: window.crypto.randomUUID(),
        reviewedEmail: operation.reviewedEmail }, operationReceipts(retained), deferredOperations(retained)));
      window.sessionStorage.setItem(operation.storageKey, raw);
      operation.storageValue = raw;
    } catch {
      clearReview(retry);
      updateOperationControls();
      announce('Operation recovery could not be saved. Enable session storage before running manual operations.', 'error');
      return;
    }
    operation.uncertain = false;
    operation.inFlight = Boolean(retry);
    state.operationMutation = operation;
    updateOperationControls();
    const scopeQuery = path.endsWith('/retry') ? '' : operationsQuery(operation.scope);
    const query = scopeQuery ? `${path.includes('?') ? '&' : '?'}${scopeQuery.slice(1)}` : '';
    const identityQuery = path === manualWorkflow || path.includes('force=true') || path.endsWith('/email-operations/test')
      ? `${path.includes('?') || query ? '&' : '?'}operationId=${encodeURIComponent(operation.operationId)}` : '';
    let committedMessage = '', dispatched = false;
    try {
      const result = await request(`${path}${query}${identityQuery}`, { method: 'POST', body: operation.body,
        beforeDispatch: () => {
          // Failure in this guard precedes fetch. An earlier uncertain dispatch still needs its journal.
          const retained = window.sessionStorage.getItem(operation.storageKey);
          if (!sameOperationDispatch(retained, operation.storageValue) ||
              !sessionIdentity.isCurrent(owner) || state.operationMutation !== operation ||
              retry && (!canRetry(operation, dispatchReview) || !matchesRememberedReview(dispatchReview.row, JSON.parse(retained)?.reviewedEmail)) ||
              listedRow && (!active || !hasReviewScope(scope, owner) || !emailHistory.isReviewCurrent(historyRevision) ||
                !rowRetryAvailable(operation, listedRow))) {
            throw new Error('The operation changed before it was sent. Refresh Operations to review current work.');
          }
          dispatched = true;
          operation.inFlight = true;
        } });
      if (!hasConfirmedResult(result, operation)) throw unconfirmedResponseError();
      committedMessage = result.data?.replayed ? `${message} was already recorded as ${result.data.status}. Review email operation ${result.data.id}.`
        : result.code === 'suppressed' ? `${message} was suppressed; no email was sent.`
        : result.manualRunId && !path.endsWith('/retry') ? `${message} Run ${result.manualRunId} queued.` : `${message} queued.`;
      operation.outcome = 'committed';
      onReceipt(`${committedMessage} Sign in again to review workflow operations.`, owner, operation);
      clearOperation(operation);
      if (sessionIdentity.isCurrent(owner)) updateOperationControls();
      if (disposed || !sessionIdentity.isCurrent(owner)) return;
      const refreshed = active ? await loadOperations({ silent: true }) : false;
      if (refreshed === true) clearReceipt(operation);
      const visibleScope = path.endsWith('/retry') ? emailHistory.route().scope : state.operationsScope;
      if (!disposed && sessionIdentity.isCurrent(owner) && active &&
          (operation.scope === visibleScope || path.endsWith('/retry') && visibleScope === 'all')) {
        announce(refreshed ? committedMessage : `${committedMessage} Operations could not be refreshed.`,
          refreshed ? 'success' : 'warning');
      }
    } catch (error) {
      if (committedMessage) {
        if (!disposed && active && sessionIdentity.isCurrent(owner)) announce(`${committedMessage} Operations could not be refreshed.`, 'warning');
        return;
      }
      const uncertain = Boolean(retry) || dispatched &&
        (error.outcomeUnknown === true || !error.status || error.status === 408 || error.status >= 500 || isAbortError(error));
      clearReview(operation);
      if (uncertain) {
        operation.uncertain = true;
        // The record saved before dispatch already requires review on restore.
        // A late uncertain outcome must not overwrite a replacement record.
        operation.outcome = 'uncertain';
        onReceipt(`${message} outcome is unconfirmed. Review Operations before retrying. Sign in again to check the authoritative result.`, owner, operation);
      } else {
        clearOperation(operation);
      }
      if (retry && !dispatched && sessionIdentity.isCurrent(owner)) {
        try { readOperationJournal(owner); } catch { /* Preserve any in-memory recovery evidence. */ }
      }
      if (sessionIdentity.isCurrent(owner)) updateOperationControls();
      if (!disposed && sessionIdentity.isCurrent(owner) && active && error.status !== 401) {
        announce(error.response?.code === 'enqueue_unconfirmed'
          ? 'The workflow reservation exists, but enqueue is still unconfirmed. An administrator can check the original Hangfire job.'
          : uncertain ? `${message} outcome is unconfirmed. Refresh Operations to review it before retrying.`
          : error.message || 'The operation was not queued.', uncertain ? 'warning' : 'error');
      }
    } finally { operation.inFlight = false; }
  }

  async function retryEmail(row) {
    const scope = emailRowScope(row);
    if (!scope || emailHistory.route().scope !== 'all' && emailHistory.route().scope !== scope) return;
    await runOperation(`/api/asap/staff/email-operations/${encodeURIComponent(row.id)}/retry`,
      `Email retry ${row.id}`, null, { version: row.version }, scope, row);
  }
  const listen = (node, name, handler) => node.addEventListener(name, handler, { signal: events.signal });
  listen(window, 'pageshow', event => {
    if (!event.persisted || !sessionIdentity.isCurrent(staffOwner)) return;
    clearReview(state.operationMutation);
    try { readOperationJournal(staffOwner, { returning: true }); } catch { /* A write still requires a readable journal. */ }
    updateOperationControls();
    if (active) void loadOperations({ silent: true });
  });
  listen(dom.operationsScope, 'change', () => {
    if (state.operationMutation) { dom.operationsScope.value = state.operationsScope; return; }
    state.operationsScope = dom.operationsScope.value;
    clearOperations();
    acceptReadinessScope(state.operationsScope); routeChanged({ replace: true });
    void loadOperations();
  });
  listen(dom.emailTestScope, 'change', () => {
    if (state.operationMutation || !emailTest.retainForDeparture()) { dom.emailTestScope.value = state.emailTestScope; return; }
    state.emailTestScope = dom.emailTestScope.value;
    acceptReadinessScope(state.emailTestScope);
    testSnapshot = null; emailTest.sync(); routeChanged({ replace: true }); void loadOperations();
  });
  for (const [index, tab] of sectionTabs.entries()) {
    listen(tab, 'click', () => { selectSection(tab.dataset.operationsSection); if (state.section === 'audit') void audit.refresh(); });
    listen(tab, 'keydown', event => {
      let next = null;
      if (event.key === 'ArrowRight') next = (index + 1) % sectionTabs.length;
      if (event.key === 'ArrowLeft') next = (index + sectionTabs.length - 1) % sectionTabs.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = sectionTabs.length - 1;
      if (next === null) return;
      event.preventDefault(); selectSection(sectionTabs[next].dataset.operationsSection, { focus: true });
      if (state.section === 'audit') void audit.refresh();
    });
  }
  for (const [button, path, message] of [[dom.runWorkflowNow, manualWorkflow, 'Workflow run'],
    [dom.runWeeklyNow, '/api/asap/staff/workflow/weekly-summary/run-now?force=true', 'Weekly summary']]) {
    // A fast acknowledgement can re-enable the button during the same pointer or keyboard gesture.
    listen(button, 'click', event => { if (event.detail <= 1) void runOperation(path, message); });
    listen(button, 'keydown', event => {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    });
  }
  listen(dom.refreshOperations, 'click', () => loadOperations());
  return {
    setStaff, setLibraries, currentRoute, currentScope: () => state.readinessScope,
    async openEmailReference(input) {
      const operationReference = input?.operationReference, operationsScope = input?.operationsScope;
      const owner = sessionIdentity.preferences();
      if (disposed || !active || !owner || !sessionIdentity.isCurrent(owner) ||
          !['admin', 'super_admin'].includes(owner.role) || !isCanonicalPositiveInt64Id(operationReference) ||
          typeof operationsScope !== 'string' || !/^[1-9]\d{0,9}$/.test(operationsScope) ||
          Number(operationsScope) <= 1 || Number(operationsScope) > 2147483647 ||
          owner.role !== 'super_admin' && operationsScope !== String(owner.organizationId)) return false;
      // A request reference owns only history presentation. Saved test scope,
      // exact recovery and provider readiness retain their existing owners.
      emailHistory.setRoute({ scope: operationsScope, reference: operationReference });
      selectSection('email', { write: false }); routeChanged({ replace: true });
      const captured = JSON.stringify(emailHistory.route());
      // Focus the accepted destination now. Completion cannot reclaim focus
      // after the user moves elsewhere during a delayed history read.
      dom.emailOperationsTable.focus();
      const loaded = await emailHistory.refresh();
      return loaded && !disposed && active && state.section === 'email' && sessionIdentity.isCurrent(owner) &&
        captured === JSON.stringify(emailHistory.route());
    },
    async openEmailScope(organizationId) {
      const owner = sessionIdentity.preferences();
      if (!active || !owner || !Number.isInteger(organizationId) || organizationId < 1 || organizationId > 2147483647) return false;
      const scope = organizationId === 1 ? 'system' : String(organizationId);
      if (owner.role !== 'super_admin' && organizationId !== owner.organizationId) return false;
      if (String(organizationId) !== state.emailTestScope && !emailTest.retainForDeparture()) return false;
      // Accept the requested presentation context before reads. An unrelated
      // queue/catalog outage must not strand the original Settings test on the
      // Workflow panel. Each saved-context, exact lookup and command still has
      // its own server-side scope/active-identity authorization.
      state.emailTestScope = String(organizationId); testSnapshot = null; populateTestScopes();
      emailHistory.setRoute({ scope }); selectSection('email', { write: false });
      routeChanged({ replace: true }); emailTest.sync(); acceptReadinessScope(state.emailTestScope);
      // Settings owns the initial destination only. The list can be used before all reads finish.
      dom.emailOperationsTable.focus();
      const loaded = await loadOperations();
      if (!active || !sessionIdentity.isCurrent(owner) || emailHistory.route().scope !== scope || state.section !== 'email') return false;
      return loaded;
    },
    async openStaffAuditScope(organizationId) {
      if (!active || !sessionIdentity.actor()) return false;
      const owner = sessionIdentity.preferences();
      const scope = owner.role === 'super_admin' ? organizationId === null ? 'all' : String(organizationId) : String(owner.organizationId);
      if (owner.role !== 'super_admin' && organizationId !== null && Number(organizationId) !== owner.organizationId) return false;
      audit.setRoute({ scope, category: 'staff' }); selectSection('audit', { write: false }); routeChanged({ replace: true });
      const loaded = await audit.refresh();
      if (loaded && active && state.section === 'audit' && sessionIdentity.isCurrent(owner)) root.querySelector('#audit-search').focus();
      return loaded;
    },
    retireCatalog() {
      if (disposed) return;
      reads.begin('operations').abort();
      audit.invalidate(); emailHistory.invalidate(); emailTest.invalidate(); testSnapshot = null;
      clearReview(state.operationMutation);
      dom.refreshOperations.disabled = false;
      setLibraries([]);
      dom.queueProgressTable.replaceChildren(element('p', { text: 'Queue progress unavailable. Refresh Operations to review current work.' }));
      emailHistory.invalidate('Email operations unavailable. Refresh Operations to review current work.');
      updateOperationControls();
    },
    activate(route) {
      active = true;
      emailHistory.activate();
      if (route) {
        const staff = sessionIdentity.preferences();
        const validScope = value => value === 'all' || value === 'system' || /^[1-9]\d{0,9}$/.test(value || '');
        if (staff?.role === 'super_admin') {
          if (validScope(route.runScope) && route.runScope !== 'system') state.operationsScope = route.runScope;
          if (/^[1-9]\d{0,9}$/.test(route.testScope || '') && Number(route.testScope) <= 2147483647 &&
              (route.testScope === state.emailTestScope || emailTest.retainForDeparture())) state.emailTestScope = route.testScope;
          populateTestScopes();
        }
        emailHistory.setRoute(route.email || { scope: route.emailScope }, { restore: true });
        audit.setRoute(route.audit); selectSection(route.section, { write: false });
      } else selectSection(state.section, { write: false });
      if (initialActionContext) {
        initialActionContext = false;
        // A restored action context initializes health once. Browsing filters
        // and later tab/route presentation never select a provider context.
        acceptReadinessScope(route?.section === 'email' && route.testScope ? state.emailTestScope : state.operationsScope);
      }
      emailTest.sync();
    },
    deactivate() { active = false; audit.deactivate(); emailHistory.deactivate(); emailTest.invalidate(); testSnapshot = null; clearOperations(); reads.begin('operations').abort(); },
    invalidate() { audit.invalidate(); emailTest.invalidate(); testSnapshot = null; clearOperations(); reads.begin('operations').abort(); },
    refreshOnEntry({ previous } = {}) {
      // Reselecting Operations refreshes the accepted view without pushing an entry.
      if (previous !== 'operations') emailHistory.resume();
      return loadOperations();
    },
    refresh: loadOperations, run: runOperation,
    inspectDeparture,
    signedOut() { active = false; setStaff(null); },
    dispose() { disposed = true; active = false; audit.dispose(); emailHistory.dispose(); emailTest.dispose(); events.abort(); reads.begin('operations').abort(); }
  };
}
