import { authorizedJson, isAbortError } from './http.js';
import { element } from './ui.js';
import { confirmAction } from './confirmation.js';

const reasons = {
  recipient_missing_or_invalid: 'Set your primary notification email in Staff Access before sending a test.',
  recipient_domain_not_allowed: 'Your notification email is blocked by this environment’s allowed-recipient policy.',
  sender_missing: 'Save a valid From address for this scope before sending a test.',
  mail_not_configured: 'Configure the System Postmark credential and approved sender before sending a test.',
  live_delivery_disabled: 'Live email sending is disabled in this environment. Configure live Postmark delivery before sending a test.',
  email_test_configuration_changed: 'Saved email settings or your account changed. Refresh the saved context before sending a new test.',
  test_configuration_changed: 'Saved email configuration changed before dispatch. This test was not sent.',
  test_delivery_mode_changed: 'Delivery mode changed before dispatch. This test was not sent.'
};
const canonicalId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) &&
  (value.length < 19 || value.length === 19 && value <= '9223372036854775807');
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const preSendFailures = new Set(['mail_not_configured', 'recipient_invalid']);
const emailStatuses = ['pending', 'sending', 'sent', 'suppressed', 'failed'];
const absenceRecheckDelay = 60000;
export const emailVersionConflict = Symbol();

// Match the SQL history projection, which strips only spaces used as padding.
const failureCode = row => typeof row.lastErrorCode === 'string' ? row.lastErrorCode.replace(/ +$/, '') || null : null;
function failureIsUncertain(row) {
  return row.status === 'failed' && !preSendFailures.has(failureCode(row));
}
const intentNotFound = error => !error.beforeDispatch && error.status === 404 && error.response?.code === 'not_found';
// QueueTestEmailAsync and staff middleware reject these requests before enqueue.
function rejectedEmailTest(error) {
  if (!error.responseReceived) return false;
  const code = error.response?.code;
  switch (error.status) {
    case 400: return ['operation_id_invalid', 'email_test_context_required', 'antiforgery_failed',
      'organization_not_found', 'staff_session_invalid'].includes(code);
    case 401: return code === 'staff_session_invalid';
    case 403: return code === 'staff_scope_forbidden';
    case 409: return ['organization_inactive', 'email_test_configuration_changed', 'live_delivery_disabled'].includes(code);
    case 429: return code === 'email_test_cooldown';
    case 503: return code === 'email_transport_unavailable';
    default: return false;
  }
}
function isProvisional(record) {
  // Earlier POST receipts had configuration evidence but no observed failure or retirement fields.
  return record.provisional === true || record.provisional === undefined && record.intendedDeliveryMode === 'postmark' &&
    typeof record.configurationVersion === 'string' && !Object.hasOwn(record, 'lastErrorCode') &&
    !Object.hasOwn(record, 'retired') && !record.versionConflict &&
    (record.status === undefined || record.status === 'pending' || record.status === 'suppressed');
}
const hasVerifiedRow = record => Boolean(record.id) && !isProvisional(record);
const canCheckAbsence = record => record && !hasVerifiedRow(record) && !record.rowWasFound &&
  !record.rejected && !record.retired && (record.pending || record.id);
const observationPending = row => row.status === 'pending' || row.status === 'sending' || failureIsUncertain(row);

export function emailRowVersionBytes(value) {
  if (typeof value !== 'string') return null;
  try {
    const bytes = window.atob(value);
    return bytes.length === 8 && window.btoa(bytes) === value ? bytes : null;
  } catch { return null; }
}

export function hasConfirmedEmailTestResult(result, operationId) {
  const { code, data } = result || {};
  if (!['queued', 'suppressed'].includes(code) || Array.isArray(data) ||
      !canonicalId(data?.id) || data.operationId !== operationId || emailRowVersionBytes(data.version) === null) return false;
  if (code === 'suppressed' ? typeof data.code !== 'string' || !data.code.trim() : data.code !== null) return false;
  if (Object.hasOwn(data, 'replayed') || Object.hasOwn(data, 'status')) {
    return data.replayed === true && emailStatuses.includes(data.status) && (code === 'suppressed') === (data.status === 'suppressed');
  }
  return typeof data.dispatchDelayed === 'boolean';
}

export function utcTimestampKey(value) {
  const parts = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?Z$/.exec(value);
  if (!parts || parts[0] !== value || parts[1].startsWith('0000-')) return null;
  const seconds = `${parts[1]}.000Z`, date = new Date(seconds);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== seconds) return null;
  return `${parts[1]}.${(parts[2] ?? '').padEnd(7, '0')}Z`;
}

export function hasValidEmailSentResult(row) {
  return row.status === 'sent'
    ? utcTimestampKey(row.sentUtc) !== null && row.lastErrorCode == null && row.suppressionReason == null
    : row.sentUtc == null;
}

function isTestObservation(row, organizationId) {
  return canonicalId(row?.id) && emailRowVersionBytes(row.version) !== null && row.organizationId === organizationId &&
    row.deliveryClass === 'operational_test' && emailStatuses.includes(row.status) && hasValidEmailSentResult(row) &&
    (row.status === 'suppressed' ? typeof row.suppressionReason === 'string' && Boolean(row.suppressionReason.trim())
      : row.suppressionReason == null);
}

function sameRecoveryRecord(record, stored) {
  return record === stored || Boolean(record && stored &&
    ['operationId', 'id', 'provisional', 'rowWasFound', 'pending', 'status', 'lastErrorCode', 'deliveryMode',
      'version', 'versionConflict', 'retired', 'rejected', 'unconfirmed']
      .every(field => record[field] === stored[field]));
}

export function emailObservationsConflict(row, observed) {
  return row.version === observed.version && Boolean(observed.status) &&
    (row.status !== observed.status || failureCode(row) !== failureCode(observed) ||
      row.status === 'sent' && observed.deliveryMode != null && row.deliveryMode !== observed.deliveryMode);
}

function conflictsWithRememberedObservation(row, observed) {
  return emailObservationsConflict(row, observed) || row.version === observed.version && observed.versionConflict === true;
}

export function emailOperationStatusLabel(row) {
  if (row[emailVersionConflict]) return 'Acceptance unconfirmed';
  if (row.status === 'pending') return 'Queued';
  if (row.status === 'sending') return 'Submitting';
  if (row.status === 'sent') {
    if (row.deliveryMode === 'postmark') return 'Provider accepted';
    if (row.deliveryMode === 'file') return 'Captured locally; no mailbox delivery';
    return 'Recorded result; delivery mode unverified';
  }
  if (row.status === 'suppressed') return 'Suppressed';
  if (row.status === 'failed') return failureIsUncertain(row) ? 'Acceptance unconfirmed' : 'Failed';
  return 'Unknown';
}

export function emailTestStatusMessage(row) {
  const reference = ` Reference ${row.id}.`;
  if (row.status === 'sent') {
    if (row.deliveryMode === 'file') return `Created a local test message. No email was sent to a mailbox.${reference}`;
    if (row.deliveryMode !== 'postmark') return `The test has a recorded result, but live delivery mode is unverified. Review Email operations.${reference}`;
    return `The email service accepted your test message. Check your inbox or junk folder.${reference}`;
  }
  if (row.status === 'suppressed') return `${reasons[row.suppressionReason] || 'The test was suppressed; no email was sent.'}${reference}`;
  if (row.status === 'failed') {
    if (failureIsUncertain(row)) {
      return `Acceptance is unconfirmed. A message may still arrive. Review this reference before requesting another test.${reference}`;
    }
    return `${reasons[failureCode(row)] || 'The email service could not complete this test. Review Email operations.'}${reference}`;
  }
  if (row.status === 'sending') return `Submitting the test email to the email service…${reference}`;
  return `Test email queued. Waiting for the email service.${reference}`;
}

// Both Settings and Operations use this same outbox intent and observer. A
// persisted operation is never POSTed again after an uncertain acknowledgement.
export function createEmailTestController({ root, context, request = authorizedJson, onOperations = () => {},
  onSubmitted = () => {}, onObservation = () => {}, focusRecovery = () => {}, pollInterval = 2000, observationLimit = 60000, acknowledgementDuration = 6000 }) {
  const dom = Object.fromEntries(['context', 'send', 'retire', 'history', 'result', 'operations', 'delivery']
    .map(name => [name, root.querySelector(`[data-email-test="${name}"]`)]));
  const events = new window.AbortController();
  let generation = 0, key = null, saved = null, record = null, loading = false, submitting = false;
  let contextRead = null, statusRead = null, timer = null, deadline = 0, disposed = false;
  let contextSequence = 0, statusSequence = 0, observing = false;
  let absence = null, retiring = false, reviewedRecord = null, latestObservation = null;
  let resultText = '', savedContextMessage = '', acknowledgement = null;
  const currentKey = value => value?.ownerKey && Number.isInteger(value.organizationId) && value.organizationId > 0
    ? `${value.ownerKey}|${value.organizationId}|${value.version ?? ''}` : null;
  const isUnresolved = value => Boolean(value && (value.pending || value.unconfirmed ||
    !value.retired && (failureIsUncertain(value) || value.id && isProvisional(value))));
  const storageKey = value => `asap.staff.email-test.${encodeURIComponent(value.ownerKey)}.${value.organizationId}`;
  const current = owner => !disposed && owner.generation === generation && key === currentKey(context()) && context().active;
  function stopReads() {
    contextRead?.abort(); contextRead = null; contextSequence += 1;
    loading = false; reviewedRecord = null; latestObservation = null;
    stopObservation();
  }
  function stopObservation() {
    statusRead?.abort(); statusRead = null; statusSequence += 1; observing = false;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  }
  function store(value) {
    try {
      const { storageKey, ...fields } = value;
      // The conflict fits in the existing slot when the key is stored only once.
      window.sessionStorage.setItem(storageKey, JSON.stringify(value.versionConflict ? fields : value));
      return true;
    } catch { return false; }
  }
  function restore(value) {
    try {
      const parsed = JSON.parse(window.sessionStorage.getItem(storageKey(value)) || 'null');
      return parsed && uuid(parsed.operationId) && (!parsed.id || canonicalId(parsed.id))
        ? { ...parsed, storageKey: storageKey(value) } : null;
    } catch { return null; }
  }
  function ownsStored(value) {
    try { return JSON.parse(window.sessionStorage.getItem(value.storageKey) || 'null')?.operationId === value.operationId; }
    catch { return false; }
  }
  function updateStored(value) { return ownsStored(value) && store(value); }
  function restoredMessage(value) {
    if (value?.retired) return dom.retire ? `Retired unrecorded client request ${value.operationId}. A message may still arrive; keep the retirement reference for operator review.` : '';
    if (value?.rejected) return reasons[value.rejectionCode] || (value.rejectionCode === 'email_test_cooldown'
      ? 'A recent test was already requested. Wait before requesting another test.' : 'The previous test request was rejected; no new message was queued.');
    if (value?.unconfirmed) return unconfirmedMessage(value);
    return value?.pending ? pendingMessage(value) : '';
  }
  function preservesRecovery(record, stored) {
    if (!record || record.operationId !== stored?.operationId || stored.id && record.id !== stored.id) return false;
    const remembered = emailRowVersionBytes(record.version) ?? '', persisted = emailRowVersionBytes(stored.version) ?? '';
    return remembered > persisted || remembered === persisted &&
      (record.unconfirmed || record.pending && !stored.pending && !stored.retired && !stored.rejected ||
        isProvisional(stored) && (hasVerifiedRow(record) || record.rowWasFound));
  }
  function reconcileStored(value) {
    const stored = restore(value);
    if (record && !stored) {
      absence = null; latestObservation = null;
      // Losing storage cannot resolve an original intent, even before its
      // first observation finishes. Retain the guard for emergency persistence.
      if (!record.retired && !record.rejected) record.unconfirmed = true;
      message(`The stored test reference is unavailable. The current request remains unresolved. Reference ${record.id || record.operationId}.`);
      render(); return true;
    }
    if (sameRecoveryRecord(record, stored)) return false;
    if (preservesRecovery(record, stored)) {
      // A failed write cannot make an older snapshot supersede unresolved in-memory evidence.
      updateStored(record);
      return false;
    }
    // The other panel can learn a late acknowledgement while this panel holds
    // a retired snapshot. Re-read shared authority before retirement or a send.
    stopObservation(); absence = null; latestObservation = null; record = stored;
    message(restoredMessage(record)); renderHistory(value); render();
    return true;
  }
  function retirementReferences(value) {
    const rows = JSON.parse(window.sessionStorage.getItem(`${storageKey(value)}.retirement-references`) || '[]');
    if (!Array.isArray(rows) || rows.some(row => !uuid(row?.operationId) || typeof row.reviewedAt !== 'string')) {
      throw new Error('Retirement references are unavailable.');
    }
    return rows;
  }
  function renderHistory(value) {
    if (!dom.history) return;
    dom.history.hidden = true;
    dom.history.querySelector('ul').replaceChildren();
    if (!value.active || key !== currentKey(value)) return;
    try {
      const references = retirementReferences(value);
      dom.history.querySelector('ul').replaceChildren(...references.map(row =>
        element('li', { text: `Request ${row.operationId}; retirement reviewed ${row.reviewedAt}.` })));
      dom.history.hidden = references.length === 0;
    } catch { /* Failure to retain references blocks retirement below. */ }
  }
  function canRetire() {
    return canCheckAbsence(record) && absence?.record === record &&
      absence.checks >= 2 && absence.lastAt - absence.firstAt >= absenceRecheckDelay;
  }
  function pendingMessage(value) {
    if (value.status === 'pending' || value.status === 'sending') {
      return `${value.status === 'pending' ? 'The test is queued for processing.' : 'The test is being submitted to the email service.'} ${dom.retire
        ? 'Review Email operations and use Refresh operations to check progress.' : 'Use View email operations to check progress.'} Another test remains blocked while this request is in progress. Reference ${value.id || value.operationId}.`;
    }
    return `The existing test is unresolved. ${dom.retire ? 'Refresh operations to check it.'
      : 'Use View email operations to check it and review recovery options.'} No new test will be requested. Reference ${value.id || value.operationId}.`;
  }
  function unconfirmedMessage(value) {
    return `The test outcome is unconfirmed. ${dom.retire ? 'Refresh operations to check it.'
      : 'Use View email operations to check it and review recovery options.'} Another test remains blocked until this request can be checked. Reference ${value.id || value.operationId}.`;
  }
  function clearAcknowledgement() {
    if (acknowledgement !== null) window.clearTimeout(acknowledgement);
    acknowledgement = null;
  }
  function message(value, brief = false) {
    clearAcknowledgement();
    resultText = value;
    renderFeedback();
    if (brief) acknowledgement = window.setTimeout(() => {
      acknowledgement = null;
      message(record?.pending ? pendingMessage(record) : '');
    }, acknowledgementDuration);
  }
  function renderFeedback() {
    dom.result.textContent = [!submitting && sendBlockedMessage(context()), savedContextMessage, resultText]
      .filter((value, index, values) => value && values.indexOf(value) === index).join(' ');
    dom.result.hidden = !dom.result.textContent;
  }
  function blockedMessage(value) {
    return value.dirty ? 'Save or discard your settings changes before sending a test email.'
      : value.blocked ? 'Wait for the current settings or operation result before sending a test email.'
        : !value.ready ? 'Load the current saved settings before sending a test email.' : '';
  }
  function sendBlockedMessage(value) {
    return blockedMessage(value) || (value.reconciling
      ? 'Checking the current test and email log before another test email can be requested.'
      : observing ? 'Checking the current test before another test email can be requested.'
        : record?.unconfirmed ? unconfirmedMessage(record) : '');
  }
  function render() {
    const value = context(), barrier = blockedMessage(value);
    dom.send.disabled = disposed || !value.active || Boolean(sendBlockedMessage(value)) || loading || submitting || retiring ||
      saved?.state !== 'ready' || isUnresolved(record);
    if (dom.retire) {
      dom.retire.hidden = !canRetire();
      dom.retire.disabled = disposed || !value.active || Boolean(barrier) || loading || submitting || observing || retiring;
    }
    if (dom.operations) {
      dom.operations.disabled = disposed || !value.active || !value.ownerKey;
    }
    renderFeedback();
  }
  function renderSaved() {
    dom.context.replaceChildren();
    const postmark = saved?.deliveryMode === 'postmark';
    const live = postmark && saved.state === 'ready';
    const mode = live ? 'Live email via Postmark'
      : postmark ? 'Postmark'
        : saved?.deliveryMode === 'file' ? 'Local capture; no mailbox delivery'
          : 'Non-delivery or unavailable transport';
    if (dom.delivery) {
      dom.delivery.hidden = !saved;
      dom.delivery.textContent = postmark && !live ? 'Saved delivery mode: Postmark' : saved ? mode : '';
      dom.delivery.classList.toggle('settings-email-test-live', live);
    }
    if (!saved) return;
    const fields = [
      ['Settings scope', `${saved.scopeName} (${saved.organizationId})`],
      ['From', saved.fromAddress ? `${saved.fromName ? `${saved.fromName} ` : ''}<${saved.fromAddress}>` : 'Not configured'],
      ['Send to', saved.recipient || 'No primary notification email']
    ];
    if (!dom.delivery) fields.push(['Delivery mode', mode]);
    const list = element('dl');
    for (const [label, value] of fields) list.append(element('dt', { text: label }), element('dd', { text: value }));
    dom.context.append(list);
  }
  async function loadContext(owner) {
    loading = true; render();
    contextRead?.abort();
    const read = new window.AbortController(), sequence = ++contextSequence;
    contextRead = read;
    try {
      const response = await request(`/api/asap/staff/email-operations/test-context?organizationId=${owner.value.organizationId}`,
        { signal: read.signal });
      if (!current(owner) || sequence !== contextSequence) return;
      const value = response?.data;
      if (response?.code !== 'ok' || value?.organizationId !== owner.value.organizationId ||
          typeof value.configurationVersion !== 'string' || !/^[0-9a-f]{64}$/i.test(value.configurationVersion)) {
        throw new Error('Saved test-email context is unavailable. Refresh before sending a test.');
      }
      saved = value; renderSaved();
      savedContextMessage = reasons[value.blockingReason] || (value.state === 'ready' ? ''
        : 'Saved test-email configuration is unavailable. Refresh Settings or Operations before sending a test.');
    } catch (error) {
      if (current(owner) && sequence === contextSequence && !isAbortError(error)) {
        savedContextMessage = 'Saved test-email context is unavailable. Refresh Settings or Operations before sending a test.';
      }
    } finally {
      if (current(owner) && sequence === contextSequence) { loading = false; contextRead = null; render(); }
    }
  }
  function acceptObservation(owner, observed, row, signal) {
    const result = { id: row.id, status: row.status, lastErrorCode: failureCode(row), version: row.version,
      deliveryMode: row.status === 'sent' ? row.deliveryMode : undefined,
      retired: false, unconfirmed: false, pending: observationPending(row) };
    const replacesHint = observed.id && (observed.id !== row.id || isProvisional(observed));
    if (replacesHint) {
      const { provisional, rowWasFound, versionConflict, ...confirmed } = observed;
      if (!updateStored({ ...confirmed, ...result })) {
        observed.rowWasFound = true;
        throw new Error('The original test reference could not be retained.');
      }
    }
    absence = null;
    Object.assign(observed, result);
    delete observed.provisional;
    delete observed.rowWasFound;
    delete observed.versionConflict;
    if (!replacesHint) updateStored(observed);
    latestObservation = { record: observed, row, signal };
    if (row.status === 'suppressed' || row.status === 'failed' || row.status === 'sent' && row.deliveryMode !== 'postmark') {
      message(emailTestStatusMessage(row));
    } else if (acknowledgement === null) {
      message(observed.pending ? pendingMessage(observed) : '');
    }
    if (row.status === 'pending' || row.status === 'sending') {
      if (Date.now() < deadline) timer = window.setTimeout(() => void observe(owner), pollInterval);
      else if (acknowledgement === null) message(pendingMessage(observed));
    }
    render();
  }
  async function lookupTest(organizationId, operationId, id, isCurrent, signal) {
    const query = `organizationId=${organizationId}&operationId=${encodeURIComponent(operationId)}`;
    const lookup = reference => request(`/api/asap/staff/email-operations/${reference}?${query}`, { signal });
    let response, paired = Boolean(id);
    try {
      response = await lookup(paired ? encodeURIComponent(id) : 'test');
    } catch (error) {
      if (!paired || !intentNotFound(error) || !isCurrent()) throw error;
      // A row hint can be wrong even when the request itself exists.
      paired = false;
      response = await lookup('test');
    }
    const row = response?.data;
    if (response?.code !== 'ok' || !isTestObservation(row, organizationId) ||
        row.operationId !== operationId || paired && row.id !== id) {
      throw new Error('The test-email status could not be confirmed.');
    }
    return row;
  }
  async function observe(owner, manual = false, retireOnMissing = false, signal) {
    if (signal?.aborted || !current(owner) || !record || submitting || retiring && !retireOnMissing) return;
    if (manual) { deadline = Date.now() + observationLimit; latestObservation = null; }
    stopObservation();
    const read = new window.AbortController(), sequence = ++statusSequence;
    const abort = () => read.abort();
    signal?.addEventListener('abort', abort, { once: true });
    statusRead = read; observing = true;
    const observed = record;
    let versionConflict = false;
    reviewedRecord = observed;
    render();
    const isCurrent = () => !read.signal.aborted && current(owner) && sequence === statusSequence && record === observed;
    try {
      const row = await lookupTest(owner.value.organizationId, observed.operationId, observed.id, isCurrent, read.signal);
      if (!isCurrent() || reconcileStored(owner.value)) return;
      if (!observed.id || observed.id === row.id) {
        const priorVersion = emailRowVersionBytes(observed.version);
        if (priorVersion !== null && emailRowVersionBytes(row.version) < priorVersion) {
          if (isProvisional(observed)) observed.rowWasFound = true;
          throw new Error('The test-email status is older than its remembered result.');
        }
        versionConflict = !isProvisional(observed) && conflictsWithRememberedObservation(row, observed);
        if (versionConflict) {
          onObservation(row, true);
          throw new Error('The test-email status conflicts with its remembered result.');
        }
      }
      try { acceptObservation(owner, observed, row, signal); }
      finally { onObservation(row); }
      // Table reads may outlast an automatic poll. Resolve the latest validated
      // observation at render time, still bound to this original request.
      return snapshot => {
        if (signal?.aborted || !current(owner) || record !== observed || latestObservation?.record !== observed ||
            latestObservation.signal?.aborted || reconcileStored(owner.value)) return null;
        if (snapshot?.id === observed.id && snapshot?.deliveryClass === 'operational_test' &&
            isTestObservation(snapshot, owner.value.organizationId)) {
          const version = emailRowVersionBytes(snapshot.version);
          if (version > emailRowVersionBytes(latestObservation.row.version)) {
            stopObservation();
            // The newer list updates processing state. Retry proof still belongs to the listed row.
            acceptObservation(owner, observed, { ...snapshot, canRetry: false }, signal);
          } else if (!observed.versionConflict && emailObservationsConflict(snapshot, observed)) {
            observed.versionConflict = true;
            observed.unconfirmed = true;
            updateStored(observed);
            message(unconfirmedMessage(observed));
            render();
          }
        }
        return observed.versionConflict ? { ...latestObservation.row, [emailVersionConflict]: true, canRetry: false } : latestObservation.row;
      };
    } catch (error) {
      if (isCurrent() && !isAbortError(error)) {
        latestObservation = null;
        if (reconcileStored(owner.value)) return;
        // An unreadable lookup cannot release a remembered terminal request:
        // it may have been retried since that result. Retain this guard across
        // panel changes and reload until an exact read can confirm its status.
        if (versionConflict) observed.versionConflict = true;
        observed.unconfirmed = true; updateStored(observed);
        // Only an authorized, exact by-intent not_found is absence evidence.
        // Repeated absence cannot prove that an older request will never commit.
        if (canCheckAbsence(observed) && intentNotFound(error)) {
          const now = Date.now();
          if (absence?.record !== observed) absence = { record: observed, firstAt: now, checks: 0 };
          absence.checks += 1; absence.lastAt = now;
          if (retireOnMissing && canRetire()) {
            try {
              const references = retirementReferences(owner.value);
              if (!references.some(row => row.operationId === observed.operationId)) {
                references.push({ operationId: observed.operationId, reviewedAt: new Date(now).toISOString() });
              }
              window.sessionStorage.setItem(`${storageKey(owner.value)}.retirement-references`, JSON.stringify(references));
              const retired = { ...observed, pending: false, retired: true, unconfirmed: false };
              if (isProvisional(observed)) {
                retired.id = null;
                delete retired.provisional;
                delete retired.status;
                delete retired.version;
              }
              if (!updateStored(retired)) throw new Error('The original reference could not be retained.');
              record = retired; absence = null; renderHistory(owner.value);
              message(`Retired the unrecorded client request ${observed.operationId}. A delayed request may still commit and a message may still arrive. A separate Send test email action creates a new request.`);
            } catch {
              absence = null;
              message(`Could not retain the retirement reference. The request remains unresolved. Request ${observed.operationId}.`);
            }
          } else {
            message(dom.retire ? `No server record was found for request ${observed.operationId}. ${canRetire()
              ? 'You may explicitly retire this unrecorded client request after one final status check.'
              : 'Refresh operations again after at least one minute before considering retirement.'} A delayed request may still commit and a message may still arrive.`
              : `The test request outcome is unconfirmed. Use View email operations to check the original request and review recovery options. A delayed request may still commit. Reference ${observed.operationId}.`);
          }
        } else {
          absence = null;
          message(unconfirmedMessage(observed));
        }
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      if (current(owner) && sequence === statusSequence) { observing = false; statusRead = null; render(); }
    }
  }
  async function retire() {
    const value = context();
    if (!disposed && value.active && key === currentKey(value) && reconcileStored(value)) return;
    if (disposed || !value.active || blockedMessage(value) || loading || submitting || observing || retiring || !canRetire()) return;
    const owner = { generation, value: { ...value } };
    const observed = record, evidence = absence, checks = absence?.checks;
    const isCurrent = () => current(owner) && record === observed && absence === evidence && absence?.checks === checks &&
      !blockedMessage(context()) && !loading && !submitting && !observing && !retiring && canRetire() && ownsStored(observed);
    if (!await confirmAction({ title: 'Retire unrecorded test request?',
      message: `Retire unrecorded request ${observed.operationId}? Repeated checks found no server record, but a delayed request may still commit and a message may still arrive. Retirement does not cancel it. The reference will be retained for operator review. No new email is requested by this action.`,
      confirmLabel: 'Retire request', tone: 'danger', isCurrent }) || !isCurrent() || reconcileStored(value)) return;
    retiring = true; render();
    try { await observe(owner, true, true); }
    finally {
      if (current(owner)) {
        retiring = false; render();
        if (record?.retired) {
          if (dom.send.disabled) focusRecovery(); else dom.send.focus();
        }
      }
    }
  }
  async function send() {
    const value = context();
    if (!disposed && value.active && key === currentKey(value) && reconcileStored(value)) return;
    if (disposed || !value.active || sendBlockedMessage(value) || loading || submitting || retiring || saved?.state !== 'ready' || isUnresolved(record)) return;
    const owner = { generation, value: { ...value } };
    const attempt = { storageKey: storageKey(value), operationId: window.crypto.randomUUID(),
      id: null, pending: true, configurationVersion: saved.configurationVersion, intendedDeliveryMode: 'postmark' };
    if (!store(attempt)) {
      message('Enable session storage before sending a test so an uncertain result can be reviewed safely.'); render(); return;
    }
    record = attempt; absence = null; submitting = true; stopReads();
    message('Requesting test email…'); render();
    try {
      const response = await request(`/api/asap/staff/email-operations/test?organizationId=${value.organizationId}&operationId=${attempt.operationId}`,
        { method: 'POST', body: { configurationVersion: attempt.configurationVersion, intendedDeliveryMode: attempt.intendedDeliveryMode },
          beforeDispatch: () => {
            if (!current(owner) || record !== attempt || !ownsStored(attempt) || sendBlockedMessage(context()) ||
                saved?.state !== 'ready' || saved.configurationVersion !== attempt.configurationVersion) {
              throw new Error('The saved email context changed before the test was sent.');
            }
          } });
      if (!hasConfirmedEmailTestResult(response, attempt.operationId)) {
        throw new Error('The test request acknowledgement is unconfirmed.');
      }
      const { data } = response;
      const previous = restore(value);
      if (attempt.id || attempt.version || previous?.operationId === attempt.operationId && (previous.id || previous.version)) {
        if (current(owner) && record === attempt) { submitting = false; reconcileStored(value); render(); }
        return;
      }
      attempt.id = data.id; attempt.version = data.version; attempt.provisional = true;
      attempt.status = response.code === 'suppressed' ? 'suppressed' : undefined;
      updateStored(attempt);
      if (!current(owner) || record !== attempt) return;
      message(response.code === 'suppressed'
        ? pendingMessage(attempt)
        : `Test email queued for processing. View Email operations for its saved result. Reference ${data.id}.`, response.code === 'queued');
      deadline = Date.now() + observationLimit;
    } catch (error) {
      const uncertain = !error.beforeDispatch && !rejectedEmailTest(error);
      if (!uncertain && !attempt.id && !attempt.version) {
        attempt.pending = false; attempt.rejected = true;
        if (error.beforeDispatch) {
          // The terminal record must fit even when the pending intent used the last available space.
          delete attempt.configurationVersion;
          delete attempt.intendedDeliveryMode;
        } else {
          attempt.rejectionCode = error.response?.code;
          attempt.retryAfterSeconds = error.response?.data?.retryAfterSeconds;
        }
        const previous = restore(value);
        if (!previous?.id && !previous?.version) updateStored(attempt);
      }
      if (!current(owner) || record !== attempt) return;
      const code = uncertain || error.beforeDispatch ? null : error.response?.code;
      if (code === 'email_test_configuration_changed') { saved = null; renderSaved(); }
      message(uncertain ? `The test request outcome is unconfirmed. ${dom.retire ? 'Refresh operations to check it.' : 'Use View email operations to check it and review recovery options.'} Reference ${attempt.id || attempt.operationId}.`
        : code === 'email_test_cooldown' ? `Wait ${error.response?.data?.retryAfterSeconds || 60} seconds before requesting another test.`
          : reasons[code] || 'The test was not queued. Refresh the saved configuration before trying again.');
    } finally {
      if (current(owner) && record === attempt) {
        submitting = false; render();
        if (attempt.id && attempt.pending) void observe(owner);
        if (!attempt.rejected) void onSubmitted(owner.value);
      }
    }
  }
  function invalidate() {
    const value = context();
    const recovery = value.active && record?.storageKey === storageKey(value) ? record : null;
    generation += 1; stopReads(); loading = false; submitting = false; retiring = false; absence = null;
    key = null; saved = null; savedContextMessage = ''; record = recovery; renderSaved(); message(''); render();
    renderHistory(value);
  }
  function sync() {
    if (disposed) return;
    const value = context(), nextKey = currentKey(value);
    if (!value.active || !nextKey) { if (key !== null) invalidate(); render(); return; }
    if (key !== nextKey) {
      invalidate(); key = nextKey; record ??= restore(value);
      if (record) message(restoredMessage(record));
    }
    reconcileStored(value);
    renderHistory(value); render();
    if (blockedMessage(value)) { stopReads(); return; }
    const owner = { generation, value: { ...value } };
    if (!saved && !loading) void loadContext(owner);
    if (record && record !== reviewedRecord && !record.rejected && !record.retired && !submitting && !observing && timer === null) { deadline = Date.now() + observationLimit; void observe(owner); }
  }
  dom.send.addEventListener('click', () => void send(), { signal: events.signal });
  dom.retire?.addEventListener('click', () => void retire(), { signal: events.signal });
  function retainForDeparture() {
    const value = context();
    if (disposed) return false;
    if (!value.active || record?.storageKey !== storageKey(value)) return true;
    reconcileStored(value);
    // Preserve an in-memory unresolved identity before navigation destroys this
    // panel, even if session storage was removed after the original submission.
    const stored = restore(value);
    if ((isUnresolved(record) || preservesRecovery(record, stored)) && !sameRecoveryRecord(record, stored) && !store(record)) {
      message(`The recovery reference could not be retained. Keep this page open and restore session storage before leaving. Reference ${record.id || record.operationId}.`);
      return false;
    }
    return true;
  }
  dom.operations?.addEventListener('click', () => {
    const value = context();
    if (disposed || !value.active || key !== currentKey(value) || !retainForDeparture()) return;
    onOperations(value.organizationId, { ownerKey: value.ownerKey });
  }, { signal: events.signal });
  render();
  async function recover(organizationId, operationId, isCurrent) {
    const value = context();
    if (!value.ownerKey || !uuid(operationId)) return null;
    const target = { ...value, organizationId };
    const targetKey = storageKey(target);
    function remembered() {
      if (record?.storageKey !== targetKey) return restore(target);
      reconcileStored(target);
      return record;
    }
    const rememberedRecord = remembered();
    const prior = rememberedRecord && { ...rememberedRecord };
    if (isUnresolved(prior) && prior.operationId !== operationId) return null;
    const row = await lookupTest(organizationId, operationId, prior?.operationId === operationId ? prior.id : null, isCurrent);
    if (!isCurrent() || !sameRecoveryRecord(prior, remembered())) return null;
    if (prior?.operationId === operationId && prior.id === row.id) {
      const version = emailRowVersionBytes(prior.version);
      if (version !== null && emailRowVersionBytes(row.version) < version ||
          !isProvisional(prior) && conflictsWithRememberedObservation(row, prior)) return null;
    }
    const recovered = { storageKey: storageKey(target), operationId, id: row.id, status: row.status, lastErrorCode: failureCode(row), version: row.version,
      deliveryMode: row.status === 'sent' ? row.deliveryMode : undefined,
      unconfirmed: false,
      pending: observationPending(row) };
    if (!store(recovered)) return null;
    if (value.organizationId === organizationId) {
      record = recovered; latestObservation = null; message(recovered.pending ? pendingMessage(recovered) : ''); render();
    }
    return row;
  }
  async function refresh({ signal } = {}) {
    const value = context();
    if (signal?.aborted || disposed || !value.active || key !== currentKey(value)) return;
    reconcileStored(value);
    const owner = { generation, value: { ...value } };
    if (!saved && !loading && !blockedMessage(value)) await loadContext(owner);
    if (!signal?.aborted && current(owner) && record && !record.rejected && !record.retired) return observe(owner, true, false, signal);
  }
  return { sync, invalidate, send, recover, refresh, retainForDeparture,
    currentReference() {
      const value = context();
      return value.active && key === currentKey(value) && record?.id
        ? { id: record.id, organizationId: value.organizationId, unconfirmed: Boolean(record.unconfirmed), versionConflict: record.versionConflict } : null;
    },
    dispose() { if (disposed) return; invalidate(); disposed = true; events.abort(); } };
}
