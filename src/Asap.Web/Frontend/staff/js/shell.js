import { authorizedJson, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { forgetRecentRequest, readRecentRequests, recentStorageKey, rememberRecentRequest, validRequestId } from './recent-requests.js';
import { element, statusLabel } from './ui.js';
import { staffSignInHref } from './router.js';

// Shell owns the application frames and receipt presentation; feature bodies
// remain owned by their controllers. Receipts are bound to one accepted epoch.
export function createStaffShell({ root, sessionIdentity, getContext, settingsScope, operationsScope,
  openRecentTitle, onViewIntent, onSignOutIntent, request = authorizedJson }) {
  const get = selector => root.querySelector(selector);
  const dom = { status: get('#app-status'), readiness: get('#email-readiness-warning'), signedOut: get('#signed-out'),
    title: get('#signed-out-title'), message: get('#signed-out-message'), signInLabel: get('#sign-in-label'), signIn: get('.sign-in'),
    workspace: get('#workspace'), actions: get('#session-actions'),
    identity: get('#staff-identity'), recent: get('#recent-work'), recentList: get('#recent-request-list') };
  const views = { queue: ['#queue-view', '#queue-title'], 'additional-copies': ['#additional-copy-view', '#additional-copy-title'],
    settings: ['#settings-view', '#settings-title'], analytics: ['#analytics-view', '#analytics-title'],
    profile: ['#profile-view', '#profile-title'], operations: ['#operations-view', '#operations-title'], search: ['#search-view', '#search-title'] };
  const tabs = [...root.querySelectorAll('.view-tab, #profile-button')];
  const profileEntry = tabs.find(tab => tab.dataset.view === 'profile');
  const reads = createLatestLoad(), events = new window.AbortController(), receipts = new Map();
  let lastOwner = null, recentKey = null, receiptSequence = 0, disposed = false, announcementSequence = 0;

  function announce(message, kind = '') {
    if (disposed) return;
    const sequence = ++announcementSequence;
    dom.status.textContent = message || ''; dom.status.className = `status-message${kind ? ` ${kind}` : ''}`;
    // A successful load clears only its own transient message. A newer save,
    // error or another feature's announcement retains presentation ownership.
    const current = () => !disposed && sequence === announcementSequence;
    const clear = () => { if (current()) announce(''); };
    clear.isCurrent = current;
    clear.update = text => { if (current()) dom.status.textContent = text; };
    return clear;
  }

  function storage() { try { return window.sessionStorage; } catch { return null; } }
  function receiptMessage() {
    const owner = sessionIdentity.preferences() || lastOwner;
    const current = [...receipts.values()].filter(receipt => sessionIdentity.sameSession(receipt.owner, owner))
      .sort((left, right) => right.sequence - left.sequence);
    const latest = current[0];
    if (latest?.feature !== 'settings') return latest?.message;
    const settings = current.filter(receipt => receipt.feature === 'settings');
    if (settings.length === 1) return latest.message;
    return settings.map(receipt => {
      const label = receipt.scope === 'system' ? 'System' : `Library ${receipt.scope}`;
      return `${label} — ${receipt.message}`;
    }).join(' ');
  }
  function isPresentationOwner(owner) {
    return owner ? sessionIdentity.sameSession(owner, sessionIdentity.preferences() || lastOwner) : !lastOwner && !sessionIdentity.actor();
  }
  function recordReceipt(message, owner, attempt, evidence = {}) {
    if (!attempt || !owner || !sessionIdentity.sameSession(owner, sessionIdentity.preferences() || lastOwner)) return;
    const receipt = receipts.get(attempt);
    if (message === undefined) {
      if (receipt) Object.assign(receipt, evidence);
      return;
    }
    const sequence = receipt?.sequence ?? ++receiptSequence;
    receipts.set(attempt, { message, owner, ...evidence, sequence, scope: attempt.context?.scope });
    if (!disposed && dom.workspace.hidden) dom.message.textContent = receiptMessage();
  }
  function clearReceipt(attempt) {
    const receipt = receipts.get(attempt);
    if (receipt && sessionIdentity.isCurrent(receipt.owner)) receipts.delete(attempt);
  }
  function settingsRefreshed(owner, review) {
    if (disposed || !sessionIdentity.isCurrent(owner) || !review) return;
    for (const [attempt, receipt] of receipts) {
      const kind = attempt.slot === 'administration-staff-mutation' ? 'staff' : 'settings';
      if (receipt.feature === 'settings' && sessionIdentity.sameSession(receipt.owner, owner) &&
          kind === review.kind && attempt.context?.scope === review.scope) receipts.delete(attempt);
    }
    void refreshReadiness();
  }
  function queueRefreshed({ sequence }) {
    if (disposed) return;
    for (const [attempt, receipt] of receipts) {
      if (sessionIdentity.isCurrent(receipt.owner) && receipt.detailAvailable && sequence > receipt.queueSequence) receipts.delete(attempt);
    }
  }

  function presentView(name, { focusHeading = true } = {}) {
    if (disposed) return;
    for (const [key, [selector]] of Object.entries(views)) get(selector).hidden = name !== key;
    for (const tab of tabs) {
      const active = tab.dataset.view === name;
      tab.classList.toggle('active', active);
      if (active) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
    }
    const heading = get(views[name][1]);
    if (focusHeading && heading.isConnected && sessionIdentity.actor()) heading.focus({ preventScroll: true });
  }

  function readinessScope(context = getContext()) {
    const scope = context.activeView === 'settings' ? settingsScope()
      : context.activeView === 'operations' ? operationsScope() : context.scope;
    return sessionIdentity.actor()?.role === 'super_admin' && /^\d+$/.test(String(scope)) ? String(scope) : 'default';
  }
  async function refreshReadiness() {
    const owner = sessionIdentity.preferences();
    if (disposed || !owner) return;
    const load = reads.begin('readiness'), scope = readinessScope();
    const current = () => !disposed && load.isCurrent() && sessionIdentity.isCurrent(owner) && readinessScope() === scope;
    try {
      const data = await request(`/api/asap/staff/email-readiness${scope === 'default' ? '' : `?organizationId=${encodeURIComponent(scope)}`}`, { signal: load.signal });
      if (!current()) return;
      const warning = data?.state === 'not_configured' ? 'Email delivery is not configured for this scope. Requests and staff workflows remain available.'
        : data?.state === 'non_delivery' ? 'Live email delivery is disabled in this environment. Requests and staff workflows remain available.'
          : data?.state === 'unavailable' ? 'Email delivery status is unavailable. Requests and staff workflows remain available.' : '';
      dom.readiness.textContent = warning; dom.readiness.hidden = !warning;
    } catch (error) {
      if (current() && !isAbortError(error) && error.status !== 401) {
        dom.readiness.textContent = 'Email delivery status is unavailable. Requests and staff workflows remain available.'; dom.readiness.hidden = false;
      }
    } finally { reads.finish('readiness', load.token); }
  }

  function renderRecent() {
    if (disposed) return;
    reads.begin('recent').abort();
    const store = storage(), items = store ? readRecentRequests(store, recentKey) : [], owner = sessionIdentity.preferences();
    dom.recentList.replaceChildren();
    if (!items.length) { dom.recentList.append(element('p', { text: 'No recently opened requests.' })); return; }
    for (const item of items) {
      const button = element('button', { type: 'button', 'data-recent-id': item.id, text: `Request ${item.id}`,
        onclick: async () => {
          if (disposed || !button.isConnected || !sessionIdentity.isCurrent(owner)) return;
          dom.recent.open = false;
          await openRecentTitle(Object.freeze({ id: item.id, owner, opener: dom.recent }));
        } });
      dom.recentList.append(button);
    }
    if (dom.recent.open) void loadRecentTitles();
  }

  async function loadRecentTitles() {
    const owner = sessionIdentity.preferences(), scope = getContext().scope;
    const buttons = [...dom.recentList.querySelectorAll('button[data-recent-id]')];
    if (disposed || !owner || !buttons.length) return;
    const load = reads.begin('recent'), query = new URLSearchParams({ scope });
    for (const { dataset } of buttons) query.append('ids', dataset.recentId);
    try {
      const data = await request(`/api/asap/staff/title-requests/recent?${query}`, { signal: load.signal });
      if (!load.isCurrent() || !sessionIdentity.isCurrent(owner) || scope !== getContext().scope || !dom.recent.open || !Array.isArray(data)) return;
      const titles = new Map(data.filter(item => validRequestId(item?.id) && typeof item.title === 'string')
        .map(item => [item.id, item.title]));
      for (const button of buttons) {
        const id = button.dataset.recentId, title = titles.get(id);
        if (button.isConnected && title) button.textContent = `${title} · Request ${id}`;
      }
    } catch {
      // The saved IDs still open through the authoritative detail route.
    } finally { reads.finish('recent', load.token); }
  }

  function rememberOpened(id) {
    const store = storage();
    if (disposed || !sessionIdentity.actor() || !store || !recentKey || !validRequestId(id)) return;
    rememberRecentRequest(store, recentKey, id);
    renderRecent();
  }
  function forgetUnavailable(id) {
    const store = storage(); if (!disposed && store && recentKey) forgetRecentRequest(store, recentKey, id);
    renderRecent();
  }

  function preferencesChanged(staff) {
    if (disposed || !sessionIdentity.isCurrent(staff)) return;
    dom.identity.textContent = staff.displayName || staff.userPrincipalName || 'Staff user';
    dom.identity.title = `${statusLabel(staff.role)} · ${staff.organizationName}`;
  }
  function showWorkspace(staff) {
    if (disposed) return;
    if (!sessionIdentity.sameSession(lastOwner, staff)) receipts.clear();
    lastOwner = staff; recentKey = recentStorageKey(staff); renderRecent();
    // Startup owns the static loading message until a feature announces something newer.
    if (announcementSequence === 0) announce('');
    dom.signedOut.hidden = true; dom.workspace.hidden = false; dom.actions.hidden = false;
    if (profileEntry) profileEntry.hidden = false;
    preferencesChanged(staff);
    get('#operations-view-tab').hidden = !['admin', 'super_admin'].includes(staff.role);
    void refreshReadiness();
  }
  function refreshSignInHref() {
    if (disposed) return;
    dom.signIn.setAttribute('href', staffSignInHref());
  }
  function showSignedOut(message, featureMessage = null, accessUnavailable = false) {
    if (disposed) return;
    refreshSignInHref();
    reads.begin('readiness').abort(); dom.readiness.hidden = true;
    const store = storage(); if (store && recentKey) { try { store.removeItem(recentKey); } catch { /* Storage may be unavailable. */ } }
    reads.begin('recent').abort(); recentKey = null; dom.recent.open = false; dom.recentList.replaceChildren();
    dom.message.textContent = receiptMessage() || featureMessage || message || 'Sign in with your authorized library account.';
    if (dom.signInLabel) dom.signInLabel.textContent = 'Sign in with Microsoft';
    dom.signedOut.hidden = false; dom.workspace.hidden = true; dom.actions.hidden = !accessUnavailable;
    if (profileEntry) profileEntry.hidden = true;
    if (accessUnavailable) { dom.identity.textContent = 'Access unavailable'; dom.identity.title = ''; }
    announce('');
  }

  function showAuthenticationFailure(category) {
    if (disposed) return;
    const failures = {
      denied: 'Sign-in was unsuccessful. This account is not authorized for ASAP. Contact your library administrator if you believe you should have access.',
      cancelled: 'Microsoft sign-in was cancelled. Try again if you want to continue.',
      temporary: 'ASAP could not complete Microsoft sign-in right now. Please try again. If the problem continues, contact your library administrator.'
    };
    const message = failures[category];
    if (!message) return;
    showSignedOut(message);
    dom.signInLabel.textContent = 'Try again with Microsoft';
    dom.title.focus({ preventScroll: true });
  }

  function showAuthenticationNotice(category) {
    const notices = {
      denied: 'A recent Microsoft sign-in attempt was unsuccessful. Your current staff session is still active. Contact your library administrator if you need help.',
      cancelled: 'A recent Microsoft sign-in attempt was cancelled. Your current staff session is still active.',
      temporary: 'A recent Microsoft sign-in attempt could not be completed. Your current staff session is still active. Please try again if needed.'
    };
    const message = notices[category];
    if (!message) return;
    announce(message);
  }

  window.addEventListener('popstate', () => {
    if (!dom.signedOut.hidden) refreshSignInHref();
  }, { signal: events.signal });
  for (const tab of tabs) tab.addEventListener('click', () => onViewIntent(tab.dataset.view), { signal: events.signal });
  get('#sign-out').addEventListener('click', () => onSignOutIntent(), { signal: events.signal });
  dom.recent.addEventListener('toggle', () => {
    if (recentKey) renderRecent();
  }, { signal: events.signal });
  return { announce, presentView, showWorkspace, showSignedOut, showAuthenticationFailure, showAuthenticationNotice, preferencesChanged, recordReceipt, clearReceipt, settingsRefreshed, queueRefreshed,
    rememberOpened, forgetUnavailable, refreshReadiness,
    configurationCommitted(scope) {
      if (disposed || !sessionIdentity.actor()) return;
      const currentScope = readinessScope();
      const effectiveScope = currentScope === 'default' ? String(sessionIdentity.actor().organizationId) : currentScope;
      if (scope !== 'system' && String(scope) !== '1' && String(scope) !== effectiveScope) return;
      reads.begin('readiness').abort();
      dom.readiness.textContent = 'Email delivery status is unavailable. Requests and staff workflows remain available.';
      dom.readiness.hidden = false;
      void refreshReadiness();
    },
    isPresentationOwner,
    signOutFailed(owner, message = 'Sign out did not complete. Please try again.') {
      if (disposed || !isPresentationOwner(owner)) return;
      const retained = dom.workspace.hidden && dom.message.textContent !== message ? dom.message.textContent : '';
      dom.message.textContent = [message, retained].filter(Boolean).join(' ');
      announce(message, 'error');
    },
    contextChanged(next, previous) {
      if (next.scope !== previous.scope && recentKey) renderRecent();
      if (readinessScope(next) !== readinessScope(previous)) void refreshReadiness();
    },
    dispose() { if (disposed) return; disposed = true; events.abort(); reads.begin('readiness').abort(); reads.begin('recent').abort(); }
  };
}
