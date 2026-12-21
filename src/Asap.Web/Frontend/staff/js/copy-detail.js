import { authorizedJson, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { byDisplayLabel } from './display-order.js';
import { researchRecordValue, trustedBibId } from './research.js';
import { createDraftScope } from './draft-scope.js';
import { confirmAction, controlSnapshot } from './confirmation.js';
import { unconfirmedResponseError, notificationOutcome, isCommittedRequestResponse } from './mutation-outcome.js';
import { element, icon, commandButton, statusLabel, dateTime, timeoutLabel, addDetail, labeledInput } from './ui.js';

export function createCopyDetailController({ host, sessionIdentity, announce, beforeOpen, isNavigationCurrent,
  onCopyChanged = () => {},
  onAlign, onOpened, onUpdated = () => {}, beforeClose, onClosed, getFocusReturn, refreshQueue, onReceipt, clearReceipt,
  getNavigationGeneration = () => 0, refreshCurrentStaff = async () => null, request: send = authorizedJson }) {
  const reads = createLatestLoad();
  let lease = null, current = null, actor = null, returnFocus = null, activeAttempt = null;
  let drafts = createDraftScope(), assignmentEditor = null, disposed = false, targetGeneration = 0;

  function isPresentationCurrent(mounted, owner) { return !disposed && mounted?.isCurrent() && sessionIdentity.isCurrent(owner); }
  function isCurrentDialogSelection(request) {
    return isPresentationCurrent(lease, actor) && host.isOpen() && current?.id === request.id;
  }
  function isCurrentDialogRequest(request) { return isCurrentDialogSelection(request) && current.version === request.version; }
  function invalidate() { targetGeneration++; reads.begin('detail-target').abort(); reads.begin('detail').abort(); reads.begin('assignment-candidates').abort(); retireAssignmentEditor(); }
  function resetDrafts() {
    reads.begin('assignment-candidates').abort(); retireAssignmentEditor(); drafts.dispose(); drafts = createDraftScope();
  }
  function disposeMounted() {
    invalidate(); drafts.dispose(); current = null; actor = null; returnFocus = null; activeAttempt = null; lease = null;
  }

  async function prepare(id, options = {}) {
    const owner = sessionIdentity.preferences();
    if (disposed || !owner) return null;
    const load = reads.begin('detail-target'), ticket = ++targetGeneration;
    const signal = options.signal ? window.AbortSignal.any([load.signal, options.signal]) : load.signal;
    const live = () => !disposed && !signal.aborted && ticket === targetGeneration && sessionIdentity.isCurrent(owner);
    try {
      const path = `/api/asap/staff/additional-copies/${encodeURIComponent(id)}`;
      const query = new URLSearchParams();
      if (options.scope) query.set('scope', options.scope);
      if (options.searchScope) query.set('searchResult', 'true');
      const request = await send(query.size ? `${path}?${query}` : path, { signal });
      return live() ? { request, owner, isCurrent: live } : null;
    } finally { reads.finish('detail-target', load.token); }
  }

  function present(target, opener, options, ticket) {
    if (disposed || !sessionIdentity.isCurrent(target.owner) || !isNavigationCurrent(ticket)) return false;
    const { request, owner } = target;
    const mounted = host.acquire({ dispose: disposeMounted, onClose: close });
    lease = mounted; actor = owner; current = null; returnFocus = opener || document.activeElement;
    drafts = createDraftScope();
    onOpened(request, options);
    renderAdditionalCopy(request); mounted.show();
    for (const name of ['input', 'change']) mounted.content.addEventListener(name, event => {
      if (isPresentationCurrent(mounted, owner) && mounted.content.contains(event.target)) drafts.touch(event.target);
    });
    announce(`Opened additional-copy task ${request.id}.`); return true;
  }

  async function open(id, opener = null, options = {}) {
    if (disposed || !sessionIdentity.actor()) return false;
    const departure = await beforeOpen(options);
    if (!departure) return false;
    const owner = sessionIdentity.preferences(), prior = current;
    announce('Loading additional-copy details...');
    try {
      const target = await prepare(id, options);
      if (!target?.isCurrent() || !departure.isCurrent()) return false;
      const alignment = await onAlign(target.request, options, owner, departure);
      if (!alignment || !target.isCurrent() || !departure.isCurrent()) return false;
      const ticket = await alignment.commit();
      return ticket !== false && present(target, opener, options, ticket);
    } catch (error) {
      if (departure.isCurrent() && sessionIdentity.isCurrent(owner) && !isAbortError(error) && error.status !== 401) {
        if (options.authoritativeRefresh && lease?.isCurrent()) {
          resetDrafts();
          current = Object.freeze({ id: String(id), version: null });
          lease.heading(prior?.title || `Additional copy ${id}`, `Additional copy ${id}`);
          lease.content.replaceChildren(element('p', { text: 'Current details could not refresh. Reload this task before performing another action.' })); lease.show();
        }
        announce(error.status === 404 ? 'That additional-copy task is no longer available.' : error.message, 'error');
      }
      return false;
    }
  }

  function allowRequestMutation(request, declaration) {
    if (!isCurrentDialogRequest(request) || activeAttempt) return false;
    const admission = drafts.admit(declaration);
    if (!admission.allowed) announce('Finish or cancel the current request changes before performing another action.', 'warning');
    return admission.allowed;
  }
  async function confirmCurrent(request, label, message, tone = 'normal') {
    if (!allowRequestMutation(request, { consumes: null })) return false;
    const stamp = drafts.stamp(), generation = getNavigationGeneration(), scope = drafts;
    const mounted = lease, values = controlSnapshot(mounted.content);
    const isCurrent = () => drafts === scope && drafts.stamp() === stamp && isNavigationCurrent(generation) &&
      controlSnapshot(mounted.content) === values && allowRequestMutation(request, { consumes: null });
    return await confirmAction({ title: label, message, confirmLabel: label, tone, isCurrent }) && isCurrent();
  }
  function trackDialogFormDraft(form) {
    const baseline = [...form.querySelectorAll('input, select, textarea')].map(control => ({ control, value: control.value }));
    const draft = drafts.register({ root: form, isDirty: () => baseline.some(item => item.control.value !== item.value) });
    return draft;
  }
  function isAssignmentEditorCurrent(editor) {
    return assignmentEditor === editor && editor.scope === drafts && editor.mounted === lease &&
      isCurrentDialogRequest(editor.request) && lease.content.contains(editor.form) && drafts.owns(editor.draft);
  }
  function retireAssignmentEditor() {
    const editor = assignmentEditor;
    assignmentEditor = null;
    if (editor) { editor.scope.release(editor.draft); editor.form.remove(); }
  }
  function disableControls(mounted) {
    const controls = [...mounted.content.querySelectorAll('input, select, textarea, button')].map(control => ({ control, disabled: control.disabled }));
    for (const item of controls) item.control.disabled = true;
    return () => { for (const item of controls) if (item.control.isConnected && mounted.isCurrent()) item.control.disabled = item.disabled; };
  }

  async function mutateAdditionalCopy(snapshot, operation, successMessage, extra = {}, draft = null) {
    if (!allowRequestMutation(snapshot, { consumes: draft })) return;
    const mounted = lease, owner = sessionIdentity.preferences();
    const generation = getNavigationGeneration();
    const attempt = { owner, snapshot, operation, outcome: 'pending', pending: true };
    const changesTotals = ['close', 'reopen', 'delete'].includes(operation);
    activeAttempt = attempt;
    const restoreControls = disableControls(mounted);
    const body = Object.freeze({ version: snapshot.version, ...(operation === 'delete' ? { actorVersion: owner.version } : {}), ...extra });
    announce('Saving additional-copy task...');
    try {
      // The command owns its authoritative outcome independently of disposable reads.
      const result = await send(`/api/asap/staff/additional-copies/${snapshot.id}${operation === 'delete' ? '' : `/${operation}`}`, {
        method: operation === 'delete' ? 'DELETE' : 'POST', body
      });
      if (operation === 'delete' ? result?.deleted !== true : !isCommittedRequestResponse(result, snapshot.id)) throw unconfirmedResponseError();
      attempt.outcome = 'committed'; attempt.pending = false;
      if (changesTotals) onCopyChanged(owner);
      const notification = notificationOutcome(result.notificationStatus, result.notificationReason, operation === 'assign' ? 'Assignment notification' : 'Notification');
      const resultStatus = result.status || result.finalStatus || result.request?.status;
      let message = `${successMessage}${resultStatus ? ` Final state: ${statusLabel(resultStatus)}.` : ''}${notification.text}`;
      onReceipt(`${message} Sign in again to review ${operation === 'delete' ? 'the updated task list' : 'the committed task'}.`, owner, attempt);
      if (!isPresentationCurrent(mounted, owner) || !isNavigationCurrent(generation)) return;
      if (operation === 'delete') {
        close({ preserveMutation: true }); announce(message, notification.partial ? 'warning' : 'success');
        const refreshed = await refreshQueue({ silent: true });
        if (refreshed === true) clearReceipt(attempt);
        if (refreshed === false && !disposed && isNavigationCurrent(generation) && sessionIdentity.isCurrent(owner)) {
          announce(`${message} The task list could not refresh.`, 'warning');
        }
        return;
      }
      let detail = result.request || (result.id ? result : null);
      if (!detail) {
        const load = reads.begin('detail');
        try {
          detail = await send(`/api/asap/staff/additional-copies/${encodeURIComponent(snapshot.id)}`, { signal: load.signal });
          if (!load.isCurrent()) return;
        }
        catch (error) { if (!isAbortError(error) && error.status !== 401) message += ' Details could not refresh.'; }
        finally { reads.finish('detail', load.token); }
      }
      if (!isPresentationCurrent(mounted, owner) || !isNavigationCurrent(generation)) return;
      if (detail?.status && detail.status !== resultStatus) message = `${successMessage} Final state: ${statusLabel(detail.status)}.${notification.text}`;
      if (result.claimClearedReason) message += ` The retained claim was cleared (${String(result.claimClearedReason).replaceAll('_', ' ')}).`;
      onReceipt(`${message} Sign in again to review the committed task.`, owner, attempt);
      if (detail) { onUpdated(detail); renderAdditionalCopy(detail); }
      else { resetDrafts(); current = Object.freeze({ id: snapshot.id, version: null }); mounted.content.replaceChildren(element('p', { text: 'The action committed. Reload this task to review current details.' })); }
      host.focusClose(); announce(message, notification.partial ? 'warning' : 'success');
      if (activeAttempt === attempt) activeAttempt = null;
      const refreshed = await refreshQueue({ silent: true });
      if (refreshed === true && detail) clearReceipt(attempt);
      if (isPresentationCurrent(mounted, owner) && isNavigationCurrent(generation)) announce(refreshed === false ? `${message} The task list could not refresh.` : message, notification.partial || refreshed === false ? 'warning' : 'success');
    } catch (error) {
      if (attempt.outcome === 'committed') {
        if (isPresentationCurrent(mounted, owner)) announce(`${successMessage} Current task details could not refresh.`, 'warning');
        return;
      }
      const definiteNoCommit = error.status === 503 && error.response?.code === 'notification_dependency_unavailable';
      const uncertain = !definiteNoCommit && (error.outcomeUnknown === true || !error.status || error.status === 408 || error.status >= 500 || isAbortError(error));
      attempt.outcome = uncertain ? 'uncertain' : 'rejected'; attempt.pending = false;
      if (uncertain && changesTotals || error.status === 409 || error.status === 404) onCopyChanged(owner);
      const message = uncertain ? 'The additional-copy action outcome could not be confirmed. Reload before trying again.'
        : error.message || 'The task changed. Review the refreshed version before trying again.';
      if (uncertain) onReceipt(`${message} Sign in again to check the authoritative result before retrying.`, owner, attempt);
      if (!isPresentationCurrent(mounted, owner)) return;
      if (error.response?.code === 'actor_changed_since_preview') {
        try { await refreshCurrentStaff(owner); }
        catch { if (isPresentationCurrent(mounted, owner)) announce('The current staff session could not be refreshed. Review it before retrying deletion.', 'error'); return; }
        if (!isPresentationCurrent(mounted, owner) || !isNavigationCurrent(generation)) return;
      }
      if (error.status === 409 || uncertain) {
        const refreshed = await refreshQueue({ silent: true });
        if (!isPresentationCurrent(mounted, owner)) return;
        const loaded = await open(snapshot.id, null, { authoritativeRefresh: true });
        if (uncertain && refreshed === true && loaded === true) clearReceipt(attempt);
        if (isCurrentDialogSelection(snapshot)) announce(message, 'error');
      } else if (error.status !== 401) announce(error.message || 'The additional-copy task could not be updated.', 'error');
    } finally {
      attempt.pending = false;
      if (activeAttempt === attempt) activeAttempt = null;
      restoreControls();
    }
  }

  async function close(options = {}) {
    if (activeAttempt?.pending && !options.force && !options.preserveMutation) {
      announce('The workflow action is in progress. Wait for its authoritative result before closing.', 'warning'); host.focusClose(); return false;
    }
    const mounted = lease;
    if (!options.force && !options.guarded && !options.preserveMutation && !await beforeClose(options)) return false;
    if (lease !== mounted) return false;
    const focusReturn = options.navigation ? null : getFocusReturn(current?.id, returnFocus);
    lease?.release({ ...options, focusReturn }); onClosed(options); return true;
  }

  function renderAdditionalCopy(request) {
    resetDrafts();
    current = Object.freeze({ ...request });
    lease?.heading(request.title, `${request.libraryOrgName} · Additional copy ${request.id}`);
    const body = document.createDocumentFragment();
    body.append(
      element('div', { className: 'detail-meta' }, [
        element('span', { className: `status-badge${request.status === 'closed' ? ' closed' : ''}`, text: statusLabel(request.status) }),
        element('span', { text: `Updated ${dateTime(request.updated)}` }),
        element('span', { text: request.claimedByDisplayName ? `Claimed by ${request.claimedByDisplayName}` : 'Unclaimed' })
      ]),
      buildAdditionalCopyActionBar(request)
    );
    const details = element('dl', { className: 'detail-grid' });
    addDetail(details, 'BIB ID', request.bibid).replaceChildren(researchRecordValue(request.bibid, request.research, 'bib', trustedBibId(request)));
    addDetail(details, 'Format', request.formatLabel || request.format);
    addDetail(details, 'Author', request.author);
    addDetail(details, 'Identifier', request.identifier);
    addDetail(details, 'Publication', request.publication);
    addDetail(details, 'Created by', request.createdByUsername);
    addDetail(details, 'Created', dateTime(request.created));
    if (request.status === 'open' && request.timeoutContext) {
      addDetail(details, 'Task timeout', timeoutLabel(request.timeoutContext.enabled, request.timeoutContext.days));
    }
    addDetail(details, 'Closed by', request.closedByUsername);
    addDetail(details, 'Closed', dateTime(request.closedAt));
    if (request.status === 'closed') addDetail(details, 'Close reason', 'No reason recorded');
    body.append(details);
    if (request.sourceTitleRequest) {
      body.append(element('a', {
        className: 'source-link',
        href: `/staff/?request=${encodeURIComponent(request.sourceTitleRequest)}`
      }, [icon('external-link'), 'Open source title request']));
    } else {
      body.append(element('p', { text: 'The source title request is no longer available.' }));
    }
    if (request.notes) {
      body.append(
        element('h3', { text: 'Notes' }),
        element('pre', { className: 'notes-history', text: request.notes })
      );
    }
    lease.content.replaceChildren(body);
  }

  function buildAdditionalCopyActionBar(request) {
    const bar = element('div', { className: 'action-bar', 'aria-label': 'Additional-copy actions' });
    if (request.capabilities?.canUnclaim && request.claimedByStaffUserId === sessionIdentity.preferences()?.id) {
      bar.append(commandButton('Unclaim', 'user-times', () => mutateAdditionalCopy(request, 'unclaim', 'Task unclaimed.')));
    } else if (request.capabilities?.canClearClaim && request.claimedByStaffUserId &&
               ['admin', 'super_admin'].includes(sessionIdentity.preferences()?.role)) {
      bar.append(commandButton('Clear claim', 'user-times', async () => {
        if (await confirmCurrent(request, 'Clear claim',
          `Clear ${request.claimedByDisplayName || 'another staff member'}'s claim? The task will remain open and unclaimed.`)) {
          mutateAdditionalCopy(request, 'clear-claim', 'Additional-copy claim cleared.');
        }
      }));
    } else if (request.capabilities?.canClaim) {
      bar.append(commandButton('Claim', 'user-plus', () => mutateAdditionalCopy(request, 'claim', 'Task claimed.'), 'primary-button'));
    }
    if (request.capabilities?.canAssign) {
      bar.append(commandButton('Assign', 'users', event => showAdditionalCopyAssignment(request, event.currentTarget)));
    }
    if (request.capabilities?.canClose) {
      bar.append(commandButton('Close task', 'check', async () => {
        if (await confirmCurrent(request, 'Close task',
          'Close this additional-copy task? It will leave the open work queue; the source patron hold will not change.')) {
          mutateAdditionalCopy(request, 'close', 'Additional-copy task closed.');
        }
      }, 'primary-button'));
    }
    if (request.capabilities?.canReopen) {
      bar.append(commandButton('Reopen task', 'undo', async () => {
        if (await confirmCurrent(request, 'Reopen task',
          'Reopen this additional-copy task? It will return to open work. An eligible retained claim stays; an invalid claim is cleared.')) {
          mutateAdditionalCopy(request, 'reopen', 'Additional-copy task reopened.');
        }
      }, 'primary-button'));
    }
    if (request.capabilities?.canDelete) {
      bar.append(commandButton('Permanently delete task', 'trash', async () => {
        if (await confirmCurrent(request, 'Delete permanently',
          `Permanently delete closed additional-copy task ${request.id}? This cannot be undone. Its deletion audit will remain.`, 'danger')) {
          mutateAdditionalCopy(request, 'delete', 'Additional-copy task deleted.');
        }
      }, 'danger-button'));
    }
    return bar;
  }

  async function showAdditionalCopyAssignment(request, returnFocus) {
    if (!isCurrentDialogRequest(request, 'additional_copy') || activeAttempt) return;
    if (assignmentEditor && !isAssignmentEditorCurrent(assignmentEditor)) retireAssignmentEditor();
    if (!allowRequestMutation(request, { consumes: assignmentEditor?.draft ?? null })) return;
    if (assignmentEditor) { assignmentEditor.select.focus(); return; }
    const load = reads.begin('assignment-candidates');
    announce('Loading eligible staff...');
    try {
      const result = await send(`/api/asap/staff/assignment-candidates?libraryOrgId=${request.libraryOrgId}`, {
        signal: load.signal
      });
      if (!load.isCurrent() || !allowRequestMutation(request, { consumes: null })) return;
      const select = element('select', { 'aria-label': 'Assign additional-copy task' });
      const candidates = byDisplayLabel(result.candidates, item => item.displayName || item.userPrincipalName || `Staff ${item.id}`);
      for (const candidate of candidates) {
        select.append(element('option', {
          value: candidate.id,
          text: candidate.displayName || candidate.userPrincipalName || `Staff ${candidate.id}`
        }));
      }
      const form = element('form', { className: 'inline-form' }, [
        labeledInput('Assign task', select),
        element('button', { type: 'submit', className: 'primary-button', disabled: candidates.length === 0 }, [icon('user-plus'), 'Assign'])
      ]);
      const draft = trackDialogFormDraft(form);
      const editor = { form, select, draft, request, scope: drafts, mounted: lease };
      assignmentEditor = editor;
      form.append(commandButton('Cancel', 'times', () => {
        if (activeAttempt || !isAssignmentEditorCurrent(editor)) return;
        retireAssignmentEditor();
        if (returnFocus?.isConnected && lease.content.contains(returnFocus)) returnFocus.focus();
        announce('Unsaved request changes discarded.');
      }));
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!isAssignmentEditorCurrent(editor)) return;
        await mutateAdditionalCopy(request, 'assign', 'Additional-copy task assigned.', {
          assigneeId: select.value
        }, draft);
      });
      lease.content.prepend(form);
      select.focus();
      announce(candidates.length ? 'Choose an assignee.' : 'No eligible staff are available.');
    } catch (error) {
      if (load.isCurrent() && isCurrentDialogRequest(request, 'additional_copy') &&
          error.status !== 401 && !isAbortError(error)) {
        announce(error.message || 'Assignable staff could not be loaded.', 'error');
      }
    } finally {
      reads.finish('assignment-candidates', load.token);
    }
  }

  return { open, prepare, present, close, mutate: mutateAdditionalCopy, invalidate,
    isDirty: () => Boolean(lease?.isCurrent() && drafts.isDirty()),
    inspectDeparture: () => ({ owner: current || lease, dirty: Boolean(lease?.isCurrent() && drafts.isDirty()),
      stamp: JSON.stringify([drafts.revision(), lease ? controlSnapshot(lease.content) : null]),
      blocked: disposed || Boolean(activeAttempt && sessionIdentity.isCurrent(activeAttempt.owner)),
      message: 'The workflow action is in progress. Wait for its authoritative result before navigating away.',
      confirmMessage: 'Discard unsaved request changes and navigate away?' }),
    signedOut() { lease?.release({ navigation: true }); invalidate(); },
    dispose() { lease?.release({ navigation: true }); disposed = true; invalidate(); drafts.dispose(); }
  };
}
