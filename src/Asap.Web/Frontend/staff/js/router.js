import { readUrl, historyPath, applyQueueContext, replaceStageUrl, replaceRequestUrl, requestUrl,
  requestedStatusFromUrl, requestedRequestIdFromUrl, requestedSettingsPanelFromUrl,
  requestedSettingsScopeFromUrl, requestedOperationalScopeFromUrl, requestedCopyStatusFromUrl,
  requestedOperationsContextFromUrl, applyOperationsContext } from './url-utils.js';

function safeStaffReturnUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') ||
      value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return null;
  let target;
  try {
    target = new URL(value, window.location.origin);
    decodeURIComponent(value);
    let decodedPath = target.pathname;
    for (let depth = 0; depth < 8; depth++) {
      if (decodedPath.includes('\\') || /[\u0000-\u001f\u007f]/.test(decodedPath) || decodedPath.startsWith('//')) return null;
      const decoded = decodeURIComponent(decodedPath);
      if (decoded === decodedPath) break;
      decodedPath = decoded;
      if (depth === 7) return null;
    }
  } catch {
    return null;
  }
  if (target.origin !== window.location.origin || !/(?:^|\/)staff\/?$/i.test(target.pathname)) return null;
  return `${target.pathname}${target.search}${target.hash}`;
}

function currentStaffReturnUrl() {
  return safeStaffReturnUrl(`${window.location.pathname}${window.location.search}${window.location.hash}`) || '/staff/';
}

export function staffSignInHref() {
  const href = new URL('/api/asap/staff/sign-in', window.location.origin);
  href.searchParams.set('returnUrl', currentStaffReturnUrl());
  return `${href.pathname}${href.search}`;
}

export function readInitialSignInFailure() {
  const location = new URL(window.location.href);
  if (!location.searchParams.has('signInError') && !location.searchParams.has('emailSearch')) return null;
  const category = location.searchParams.get('signInError');
  location.searchParams.delete('emailSearch');
  location.searchParams.delete('signInError');
  window.history.replaceState(
    window.history.state,
    '',
    `${location.pathname}${location.search}${location.hash}`
  );
  return ['denied', 'cancelled', 'temporary'].includes(category) ? category : null;
}

function returnsToResults(href) {
  const stage = requestedStatusFromUrl(href);
  return stage === 'search' || stage === 'operations' && requestedOperationsContextFromUrl(href).section === 'email';
}

export function parseStaffRoute(href) {
  const stage = requestedStatusFromUrl(href);
  return Object.freeze({ stage, requestId: requestedRequestIdFromUrl(href),
    scope: requestedOperationalScopeFromUrl(href), copyStatus: requestedCopyStatusFromUrl(href),
    settingsScope: requestedSettingsScopeFromUrl(href), panel: requestedSettingsPanelFromUrl(href),
    operations: requestedOperationsContextFromUrl(href) });
}

export function createRouter() {
  let accepted = null;
  let restoring = null;
  let closing = false;
  let closingOrigin = null;
  const events = new window.AbortController();
  // Private view state can use an entry as a weak key. A replacement keeps
  // that identity. A push after Back retires every displaced forward entry.
  const entries = [];
  const pendingOperations = new WeakMap();
  let entrySession = null;
  function entryFor(marker) {
    if (!marker) return null;
    if (entrySession !== marker.session) {
      entries.length = 0;
      entrySession = marker.session;
    }
    const { index } = marker;
    if (!entries[index]) {
      const entry = Object.freeze({ isRetained: () => entries[index] === entry });
      entries[index] = entry;
    }
    return entries[index];
  }
  function currentEntry() { return entryFor(window.history.state?.asapStaff); }

  function initializeStaffHistory() {
    if (!window.history.state?.asapStaff) {
      window.history.replaceState({ asapStaff: { session: window.crypto.randomUUID(), index: 0 } }, '', window.location.href);
    }
  }

  function staffHistorySnapshot() {
    return { href: window.location.href, state: window.history.state };
  }

  function restoreStaffHistory(snapshot) {
    const current = window.history.state?.asapStaff;
    const previous = snapshot.state?.asapStaff;
    if (current && previous && current.session === previous.session && current.index !== previous.index) {
      window.history.go(previous.index - current.index);
      return true;
    }
    window.history.replaceState(snapshot.state, '', snapshot.href);
    pendingOperations.delete(currentEntry());
    return false;
  }

  function reject() {
    if (!restoring && accepted && restoreStaffHistory(accepted)) restoring = Promise.withResolvers();
    return restoring?.promise;
  }

  function finishRestore() {
    restoring?.resolve();
    restoring = null;
  }

  function writeHistory(path, replace = false, detailOrigin = null) {
    initializeStaffHistory();
    const previous = window.history.state.asapStaff;
    const currentPath = historyPath(readUrl());
    if (!replace && path === currentPath) return;
    const marker = { session: previous.session, index: previous.index + (replace ? 0 : 1), detailOrigin };
    window.history[replace ? 'replaceState' : 'pushState']({ asapStaff: marker }, '', path);
    if (!replace) entries.splice(marker.index);
  }

  function closeDetailHistory(stage, context = {}) {
    const marker = window.history.state?.asapStaff;
    const path = replaceStageUrl(window.location.href, stage, context);
    if (marker?.detailOrigin && marker.detailOrigin.index === marker.index - 1 &&
        (marker.detailOrigin.path === path || returnsToResults(new URL(marker.detailOrigin.path, window.location.href).href))) {
      window.history.back();
      return true;
    }
    writeHistory(path, true);
    return false;
  }

  function pushRequestParameter(id, stage, context = {}) {
    initializeStaffHistory();
    const marker = window.history.state.asapStaff;
    const origin = { index: marker.index, path: historyPath(readUrl()) };
    writeHistory(requestUrl(window.location.href, id, stage, context), false, origin);
  }

  function pushStageParameter(stage, context = {}) {
    writeHistory(replaceStageUrl(window.location.href, stage, context));
  }

  function pushSettingsPanelParameter(panel) {
    const url = readUrl();
    applyOperationsContext(url, null);
    url.searchParams.delete('request');
    url.searchParams.set('stage', 'settings');
    url.hash = `settings-${panel}`;
    url.searchParams.delete('scope');
    url.searchParams.delete('copyStatus');
    writeHistory(historyPath(url));
  }

  function pushSettingsScopeParameter(scope) {
    const url = readUrl();
    applyOperationsContext(url, null);
    url.searchParams.set('stage', 'settings');
    url.searchParams.set('settingsScope', String(scope));
    writeHistory(historyPath(url));
  }

  function pushSettingsRouteParameter(scope, panel) {
    const url = readUrl();
    applyOperationsContext(url, null);
    url.searchParams.delete('request');
    url.searchParams.set('stage', 'settings');
    url.searchParams.set('settingsScope', String(scope));
    url.hash = `settings-${panel}`;
    url.searchParams.delete('scope');
    url.searchParams.delete('copyStatus');
    writeHistory(historyPath(url));
  }

  function replaceRequestParameter(id, additionalCopy = false, context = {}, stage = null) {
    const url = new URL(replaceRequestUrl(window.location.href, id, additionalCopy), window.location.href);
    if (stage && requestedStatusFromUrl(url.href) !== stage) url.searchParams.set('stage', stage);
    url.searchParams.delete('settingsScope');
    applyQueueContext(url, requestedStatusFromUrl(url.href), context);
    writeHistory(historyPath(url), true, window.history.state?.asapStaff?.detailOrigin);
  }

  function replaceStageParameter(stage, context = {}) {
    writeHistory(replaceStageUrl(window.location.href, stage, context), true);
  }

  function remember() { accepted = Object.freeze(staffHistorySnapshot()); }
  function atEntry(snapshot) {
    const current = window.history.state?.asapStaff, prior = snapshot.state?.asapStaff;
    return current?.session === prior?.session && current?.index === prior?.index;
  }
  function isCurrent(snapshot) {
    return snapshot === accepted && atEntry(snapshot) && window.location.href === snapshot.href;
  }
  function replaceAcceptedQueue(stage, context) {
    const source = accepted || staffHistorySnapshot();
    const route = parseStaffRoute(source.href);
    const url = new URL(route.requestId
      ? replaceRequestUrl(source.href, route.requestId, stage === 'additional_copies')
      : replaceStageUrl(source.href, stage, context), source.href);
    url.searchParams.set('stage', stage);
    applyQueueContext(url, stage, context);
    if (atEntry(source)) {
      writeHistory(historyPath(url), true, source.state?.asapStaff?.detailOrigin); remember();
    } else {
      // A traversal is still validating against this source. Update its accepted
      // entry, then let rejection restore that entry without rewriting the target.
      accepted = Object.freeze({ ...source, href: url.href });
    }
  }
  return {
    requested: () => parseStaffRoute(window.location.href),
    currentEntry,
    snapshot: () => accepted,
    remember,
    replaceAcceptedQueue,
    busy: () => Boolean(restoring) || closing,
    isCurrent, reject,
    closeDetail(stage, context) {
      closingOrigin = window.history.state?.asapStaff?.detailOrigin || null;
      closing = closeDetailHistory(stage, context);
      if (!closing) remember();
      return closing;
    },
    pushRequest: pushRequestParameter, pushStage: pushStageParameter,
    replaceRequest: replaceRequestParameter, replaceStage: replaceStageParameter,
    pushSettingsPanel: pushSettingsPanelParameter, pushSettingsScope: pushSettingsScopeParameter,
    pushSettingsRoute: pushSettingsRouteParameter,
    pushOperationsRoute(context, { replace = false } = {}) {
      const source = replace ? accepted : null;
      const path = replaceStageUrl(source?.href ?? window.location.href, 'operations', { operations: context });
      if (source?.state?.asapStaff && !atEntry(source)) {
        // The mounted view still owns its edits while a traversal validates.
        // Leave the target and its detail origin intact. The source may next
        // be reached by rejection, Back or closing the accepted request.
        pendingOperations.set(entryFor(source.state.asapStaff), path);
        accepted = Object.freeze({ ...source, href: new URL(path, source.href).href });
        return;
      }
      writeHistory(path, replace); remember();
    },
    start(onTraversal) {
      initializeStaffHistory(); remember();
      window.addEventListener('popstate', () => {
        const entry = currentEntry(), path = pendingOperations.get(entry);
        if (path) {
          window.history.replaceState(window.history.state, '', path);
          pendingOperations.delete(entry);
        }
        if (restoring) {
          if (!isCurrent(accepted) && restoreStaffHistory(accepted)) return;
          finishRestore();
          return;
        }
        if (closing) {
          closing = false;
          if (window.history.state?.asapStaff?.index === closingOrigin?.index &&
              historyPath(readUrl()) === closingOrigin?.path) {
            if (returnsToResults()) void onTraversal();
            else remember();
            return;
          }
        }
        void onTraversal();
      }, { signal: events.signal });
      window.addEventListener('hashchange', () => {
        if (requestedStatusFromUrl() === 'settings' && !restoring && accepted?.href !== window.location.href) void onTraversal();
      }, { signal: events.signal });
    },
    dispose() { events.abort(); finishRestore(); entries.length = 0; }
  };
}
