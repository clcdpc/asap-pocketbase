import { authorizedJson, isAbortError, loadStaffSession } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { byDisplayLabel } from './display-order.js';
import { externalResearchLinks, researchRecordUrl, trustedBibId } from './research.js';
import { RequestRowActions, eligibleRowActions } from './request-row-actions.js';
import { element, dateTime, closeReasonLabel, timeoutLabel } from './ui.js';

function detachGridContainer(container) {
  const replacement = container.cloneNode(false);
  container.replaceWith(replacement);
  return replacement;
}

function createQueueGrid(options, container, onDisplay, canDisplay = null) {
  // Grid.js 6 forceRender reuses a mutable store/pipeline: old sort completions
  // can replace newer filtered rows. Give each revision its own instance while
  // keeping the outer queue/focus owner stable and preserving its selected sort.
  let disposed = false;
  let displayed = null;
  let current = create(options, null, Boolean(canDisplay));

  function create(configuration, sort = null, stage = false) {
    // Grid.js normalizes columns in place; retain pristine options for later revisions.
    // A newly mounted sort button initializes direction from its column.
    const columns = configuration.columns.map((column, index) => {
      const selected = sort?.columns.find(item => item.index === index);
      return selected ? { ...column, sort: { ...column.sort, direction: selected.direction } } : { ...column };
    });
    const grid = new window.gridjs.Grid({ ...configuration, columns });
    const store = grid.config.store, dispatch = store.dispatch.bind(store);
    store.dispatch = update => dispatch(state => {
      const next = update(state);
      // These grids process accepted local arrays, never a Grid.js server
      // fetch. Deferred Sort/Pagination effects must retain the accepted view
      // rather than paint a second loading indicator after the frame commits.
      return state.data && next.data === state.data && next.status === 1
        ? { ...next, status: state.status } : next;
    });
    if (sort) {
      grid.config.store.dispatch(state => ({ ...state,
        sort: { ...sort, columns: sort.columns.map(column => ({ ...column })) } }));
    }
    const pipeline = grid.config.pipeline;
    const process = pipeline.process.bind(pipeline);
    let tail = Promise.resolve();
    let retired = false, pending = 0, destroyed = false;
    let observer = null, unsubscribe = null;
    const cleanup = () => {
      if (retired && !pending && !destroyed) {
        destroyed = true;
        grid.destroy();
      }
    };
    pipeline.process = (...args) => {
      // A throttled render may enter after retirement. Already-entered work
      // finishes against its detached frame before destroy unregisters Sort.
      if (retired) return Promise.resolve(null);
      pending++;
      const result = tail.then(() => {
        if (retired) return null;
        // Mounting Sort can invalidate an earlier run's cache marker. Recompute
        // these local array rows in order, including every current processor.
        pipeline.clearCache();
        return process(...args);
      });
      const complete = () => { pending--; cleanup(); };
      tail = result.then(complete, complete);
      return result;
    };
    const frame = document.createElement('div');
    const revision = { grid, frame, retire() {
      retired = true;
      observer?.disconnect(); unsubscribe?.();
      frame.remove(); cleanup();
    } };
    const display = () => {
      const active = container.contains(document.activeElement) ? document.activeElement : null;
      displayed?.retire();
      container.replaceChildren(frame);
      displayed = revision;
      onDisplay?.(frame, configuration, active);
    };
    if (stage) {
      // A status selection filters accepted rows. Grid.js first mounts an empty
      // body, then commits data asynchronously. Keep the previous rows inert
      // until the replacement has committed its own rows, including an empty result.
      const present = () => {
        const state = grid.config.store.getState(), body = frame.querySelector('tbody');
        // Vendored Grid.js 6.2.0 status 3 is Rendered; its store may lead the DOM.
        if (disposed || retired || pending || canDisplay?.() === false || state.status !== 3 ||
            !body || body.rows.length !== Math.max(1, state.data?.rows.length ?? 0)) return;
        observer.disconnect(); unsubscribe();
        display();
      };
      observer = new window.MutationObserver(present);
      observer.observe(frame, { childList: true, subtree: true });
      unsubscribe = grid.config.store.subscribe(present);
    } else {
      display();
    }
    grid.render(frame);
    return revision;
  }

  return {
    // A pending status revision has already reset pagination; the retained
    // visible frame still belongs to the previous status until the atomic swap.
    page: () => current === displayed ? Number(container.querySelector('.gridjs-currentPage')?.textContent || 1) - 1 : 0,
    replaceRows(rows, page = 0, stage = false) {
      if (disposed) return;
      const sort = stage ? null : current.grid.config.store.getState().sort;
      if (current !== displayed) current.retire();
      if (stage) displayed?.frame.querySelector('tbody')?.setAttribute('inert', '');
      const pagination = options.pagination && { ...options.pagination, page };
      current = create({ ...options, data: rows, pagination }, sort, stage);
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      current.retire();
      if (displayed !== current) displayed?.retire();
    }
  };
}

function labelGrid(grid, regionLabel) {
  const wrapper = grid.querySelector('.gridjs-wrapper');
  if (!wrapper) return;
  if (regionLabel) {
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region');
    wrapper.setAttribute('aria-label', regionLabel);
  }
  for (const header of wrapper.querySelectorAll('thead th')) {
    const button = header.querySelector('button.gridjs-sort');
    if (!button) continue;
    const label = header.querySelector('.gridjs-th-content').textContent.trim();
    const ascending = button.classList.contains('gridjs-sort-asc');
    const descending = button.classList.contains('gridjs-sort-desc');
    header.setAttribute('aria-sort', ascending ? 'ascending' : descending ? 'descending' : 'none');
    const action = `Sort ${label} ${ascending ? 'descending' : 'ascending'}`;
    button.setAttribute('aria-label', action);
    button.title = action;
  }
}

function bindGridAccessibility(root, getGrid, signal, regionLabel) {
  const gridAccessibility = new window.MutationObserver(() => labelGrid(getGrid(), regionLabel));
  gridAccessibility.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  root.addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key)) return;
    const header = event.target.closest('thead th');
    const button = header?.querySelector('button.gridjs-sort');
    if (!button || !getGrid().contains(header) || event.target !== header && event.target !== button) return;
    // Grid handles Enter on the header, including events bubbling from its
    // native sort button. Own this key once so the button's default click
    // cannot immediately undo that sort. Keep Shift's multi-sort semantics.
    event.preventDefault();
    event.stopPropagation();
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: event.shiftKey }));
  }, { capture: true, signal });
  return gridAccessibility;
}

function bindStatusTabs(tabs, key, intent, signal) {
  for (const tab of tabs) {
    tab.addEventListener('click', () => intent(tab.dataset[key]), { signal });
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.indexOf(tab);
      const offset = event.key === 'ArrowRight' ? 1 : -1;
      const target = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
        : tabs[(index + offset + tabs.length) % tabs.length];
      target.focus(); target.click();
    }, { signal });
  }
}

function populateLibraries(select, organizations, scope) {
  select.replaceChildren(element('option', { value: 'all', text: 'All libraries' }));
  for (const organization of byDisplayLabel(organizations)) {
    select.append(element('option', { value: organization.id, text: organization.name }));
  }
  select.value = scope;
}

function affectsProjection(scope, loadedScope) {
  return scope === 'system' || String(scope) === '1' || loadedScope === 'all' || String(scope) === loadedScope;
}

function focusPort({ grid, label, fallback, sessionIdentity, getContext, copy, selector = '.grid-open' }) {
  const owner = sessionIdentity.preferences();
  const context = getContext();
  return { root: grid, fallback,
    target: () => [...grid().querySelectorAll(selector)].find(button => {
      const name = button.getAttribute('aria-label') || '';
      return name === label || name.startsWith(`${label}: `);
    }),
    isCurrent: () => sessionIdentity.isCurrent(owner) && getContext().activeView === context.activeView &&
      getContext().scope === context.scope && (copy ? getContext().additionalCopyStatus === context.additionalCopyStatus : getContext().status === context.status)
  };
}

async function readTitleQueue(path, options) {
  // Keep private search terms in the POST body and recheck identity before accepting the read.
  const result = await authorizedJson(path, options);
  await loadStaffSession({ signal: options.signal });
  return result;
}

function titleQueuePager({ page, pageSize, total }, onPage) {
  const last = Math.ceil(total / pageSize);
  const first = Math.max(1, Math.min(page - 1, last - 2));
  const end = Math.min(last, first + 2);
  const button = (value, label, text, current = false) => element('button', {
    type: 'button', title: label, 'aria-label': label, text,
    'aria-current': current ? 'page' : null, className: current ? 'gridjs-currentPage' : '',
    disabled: value < 1 || value > last, onclick: () => onPage(value)
  });
  const number = (value, label = `Page ${value}`) => button(value, label, String(value), value === page);
  const spread = () => element('span', { className: 'gridjs-spread', 'aria-hidden': 'true', text: '…' });
  return element('div', { className: 'gridjs-footer' }, element('div', { className: 'gridjs-pagination' }, [
    element('div', { className: 'gridjs-summary', role: 'status', 'aria-live': 'polite', title: `Page ${page} of ${last}`,
      text: `Showing ${(page - 1) * pageSize + 1} to ${Math.min(page * pageSize, total)} of ${total} results` }),
    element('div', { className: 'gridjs-pages' }, [
      button(page - 1, 'Previous', 'Previous'),
      ...(first > 1 ? [number(1, 'First page'), spread()] : []),
      ...Array.from({ length: end - first + 1 }, (_, index) => number(first + index)),
      ...(end < last ? [spread(), number(last)] : []),
      button(page + 1, 'Next', 'Next')
    ])
  ]));
}

export function createTitleQueue({ root, sessionIdentity, claimsFilter, getContext, announce,
  onOpen, onScopeIntent, onStatusIntent, onScopeAccepted, onLibraries, onRefreshed, onRendered,
  onNewSuggestion = null, polarisLookup = null, onExplicitRefresh = () => {},
  resolveScope = () => getContext().scope,
  request = readTitleQueue, debounceMs = 180 }) {
  const dom = {
    statusTabs: [...root.querySelectorAll('#status-tabs [data-status]')],
    countState: root.querySelector('#status-count-state'),
    navigationCount: root.ownerDocument.querySelector('#requests-count'),
    navigationState: root.ownerDocument.querySelector('#requests-count-state'),
    scopeField: root.querySelector('#scope-field'),
    scope: root.querySelector('#library-scope'),
    search: root.querySelector('#request-search'),
    claim: root.querySelector('#claim-filter'),
    tag: root.querySelector('#tag-filter'),
    similar: root.querySelector('#similar-filter'),
    similarField: root.querySelector('#similar-filter-field'),
    refresh: root.querySelector('#refresh-queue'),
    grid: root.querySelector('#request-grid'),
    empty: root.querySelector('#queue-empty'),
  };
  const state = { requests: [], grid: null, result: null, loadedQuery: null, loadedOwner: null,
    page: 1, sort: [], countState: 'unavailable', stale: true, refreshRequired: false, sequence: 0 };
  const statusCounts = dom.statusTabs.map(tab => {
    tab.querySelector('.status-count')?.remove();
    const label = tab.textContent.trim();
    const count = element('span', { className: 'status-count quiet', 'aria-hidden': 'true' });
    tab.append(' ', count);
    return { tab, label, count };
  });
  const isReady = (context, resetFilters = false) => !state.stale && !state.refreshRequired &&
    sameQuery(context, resetFilters) && sessionIdentity.isCurrent(state.loadedOwner);
  const reads = createLatestLoad();
  const events = new window.AbortController();
  const claimsControl = claimsFilter.bind(dom.claim, () => changeQuery());
  let pendingRefresh = null, hiddenResult = null, gridNeedsRender = false, libraryRevision = 0;
  let disposed = false, acceptingScope = false, targetGeneration = 0, lookupContext = null, searchTimer = null;
  let renderedResult = null, clearLoading = null, loadingQuery = null;
  const gridAccessibility = bindGridAccessibility(root, () => dom.grid, events.signal, 'Title requests');

  function closeLookup() { if (lookupContext) polarisLookup?.close(lookupContext); lookupContext = null; }
  function invalidate() {
    closeLookup(); targetGeneration++; reads.begin('queue-target').abort();
  }

  function cancelRefresh() {
    clearTimeout(searchTimer); searchTimer = null;
    reads.begin('queue').abort();
    pendingRefresh = null;
    loadingQuery = null;
    dom.refresh.disabled = false;
    finishLoading();
  }

  function finishLoading() {
    dom.grid.setAttribute('aria-busy', 'false');
    if (typeof clearLoading === 'function') clearLoading();
    clearLoading = null;
  }

  function queryFor(context, scope = context.scope, resetFilters = false) {
    const changedContext = scope !== getContext().scope || context.status !== getContext().status;
    const reset = resetFilters || changedContext;
    const hasFilters = dom.search.value.trim() || dom.tag.value !== 'all' || dom.similar.value !== 'all';
    return { scope, status: context.status, search: reset ? '' : dom.search.value.trim(), claim: claimsFilter.value(),
      tag: reset ? 'all' : dom.tag.value, similarity: !reset && context.status === 'suggestion' ? dom.similar.value : 'all',
      sort: changedContext ? [] : state.sort, page: changedContext || reset && hasFilters ? 1 : state.page };
  }

  function sameQuery(context, resetFilters = false) {
    return state.loadedQuery !== null && JSON.stringify(state.loadedQuery) === JSON.stringify(queryFor(context, context.scope, resetFilters));
  }

  function changeQuery({ debounce = false, keepPage = false } = {}) {
    if (disposed || !sessionIdentity.actor()) return;
    if (!keepPage) state.page = 1;
    const context = getContext();
    if (isReady(context) || loadingQuery === JSON.stringify(queryFor(context))) return;
    invalidate(); cancelRefresh();
    state.refreshRequired = true;
    state.countState = 'loading'; renderCounts();
    suspendRows();
    if (debounce) searchTimer = setTimeout(() => { searchTimer = null; void refresh(); }, debounceMs);
    else void refresh();
  }

  function suspendRows() {
    const body = dom.grid.querySelector('tbody');
    if (body?.contains(document.activeElement)) dom.refresh.focus();
    body?.setAttribute('inert', '');
  }

  function requireRefresh(owner, scope) {
    if (disposed || !sessionIdentity.isCurrent(owner)) { return; }
    // A prepared navigation target can belong to a different scope from its source.
    targetGeneration++;
    if (!affectsProjection(scope, getContext().scope)) { return; }
    // A command may still own a recovery dialog. Withdraw counts without retiring its opener.
    cancelRefresh();
    state.refreshRequired = true;
    state.countState = 'unavailable';
    renderCounts();
  }

  function renderNavigationCount(total = null) {
    const value = total === null ? '' : ` (${total})`;
    const message = total !== null ? '' : state.countState === 'loading'
      ? 'Suggestions count loading.' : 'Suggestions count unavailable. Refresh to try again.';
    if (dom.navigationCount.textContent !== value) { dom.navigationCount.textContent = value; }
    if (dom.navigationState.textContent !== message) { dom.navigationState.textContent = message; }
  }

  function validateResult(result, query, owner) {
    const validScope = result?.scope === 'all' || typeof result?.scope === 'string' &&
      /^[1-9]\d{0,9}$/.test(result.scope) && Number(result.scope) > 1;
    if (!validScope || owner.role !== 'super_admin' && result.scope !== String(owner.organizationId) ||
        result.status !== query.status || result.pageSize !== 25 || !Number.isSafeInteger(result.total) || result.total < 0 ||
        result.page !== Math.min(query.page, Math.max(1, Math.ceil(result.total / 25))) ||
        !Array.isArray(result.items) || result.items.length !== Math.min(25, Math.max(0, result.total - (result.page - 1) * 25)) ||
        result.items.some(item => item?.status !== query.status) || !result.statusCounts ||
        statusCounts.some(({ tab }) => !Number.isSafeInteger(result.statusCounts[tab.dataset.status] ?? 0)) ||
        !Number.isSafeInteger(result.suggestionClaimTotal) || !Array.isArray(result.workflowTags) ||
        typeof result.tag !== 'string') {
      throw new Error('Requests could not be loaded. Refresh to try again.');
    }
  }

  function renderCounts() {
    const available = state.countState === 'ready' && !state.stale &&
      state.result?.scope === getContext().scope && sessionIdentity.isCurrent(state.loadedOwner);
    const loading = state.countState === 'loading';
    if (loading) dom.grid.setAttribute('aria-busy', 'true');
    if (!available) { dom.empty.hidden = true; renderNavigationCount(); }
    else {
      const context = getContext();
      renderNavigationCount(context.activeView === 'queue' && context.status === 'suggestion' && state.result.status === 'suggestion'
        ? state.result.total : state.result.suggestionClaimTotal);
    }
    for (const { tab, label, count } of statusCounts) {
      const total = available ? state.result.statusCounts[tab.dataset.status] ?? 0 : null;
      count.textContent = available ? `(${total})` : loading ? '(…)' : '(—)';
      count.classList.toggle('quiet', !total);
      tab.setAttribute('aria-label', `${label} (${available ? total : loading ? 'count loading' : 'count unavailable'})`);
    }
    dom.countState.textContent = available ? '' : loading ? 'Counts loading…' : 'Current requests unavailable. Refresh to try again.';
    // Counts and selection can widen a tab after keyboard focus has moved.
    dom.statusTabs.find(tab => tab === document.activeElement)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  async function prepare(context, detail, resetFilters = false) {
    const owner = sessionIdentity.preferences(), load = reads.begin('queue-target'), ticket = ++targetGeneration;
    const sequence = state.sequence;
    const live = () => !disposed && !load.signal.aborted && ticket === targetGeneration &&
      sequence === state.sequence && sessionIdentity.isCurrent(owner);
    try {
      const scope = owner.role === 'super_admin' ? context.scope : String(owner.organizationId);
      const query = queryFor(context, scope, resetFilters || getContext().activeView !== 'queue');
      const anchor = detail ? { id: detail.id, version: detail.version } : null;
      const result = await request('/api/asap/staff/title-requests/queue', { method: 'POST', body: { ...query, anchor }, signal: load.signal });
      if (!live()) return null;
      validateResult(result, query, owner);
      if (detail && result.anchorMatches !== true) { throw new Error('The request changed. Open it again to review the current version.'); }
      return { scope: result.scope, isCurrent: live, accept() {
        if (disposed || !sessionIdentity.isCurrent(owner) || result.scope !== getContext().scope) { return; }
        cancelRefresh();
        acceptResult(result, query, ++state.sequence, owner);
      } };
    } finally { reads.finish('queue-target', load.token); }
  }

  function acceptResult(result, query, sequence, owner, catalog = libraryRevision, reviewed = false) {
    if (disposed || !sessionIdentity.isCurrent(owner) || result.scope !== getContext().scope || result.status !== getContext().status) return;
    state.requests = Object.freeze(result.items.map(item => Object.freeze({ ...item })));
    state.result = result;
    state.page = result.page; state.sort = query.sort;
    state.loadedQuery = { ...query, scope: result.scope, tag: result.tag, page: result.page };
    state.loadedOwner = owner;
    state.countState = 'ready';
    state.stale = false;
    state.refreshRequired = false;
    if (dom.search.value.trim() !== query.search) dom.search.value = query.search;
    dom.similar.value = query.similarity;
    renderCounts(); populateTags(result.tag);
    if (getContext().activeView === 'queue') renderGrid();
    else gridNeedsRender = true;
    const presentation = { organizations: result.organizations, catalog, sequence };
    if (getContext().activeView === 'queue') { presentResult(presentation); }
    else {
      if (reviewed) { publishLibraries(presentation); }
      hiddenResult = presentation;
    }
  }

  function publishLibraries({ organizations, catalog }) {
    if (state.loadedOwner.role === 'super_admin' && catalog === libraryRevision) {
      setLibraries(organizations); onLibraries(organizations);
    }
  }

  function presentResult(presentation) {
    publishLibraries(presentation);
    onRefreshed({ sequence: presentation.sequence, items: state.requests,
      context: { scope: state.result.scope, status: state.result.status } });
    hiddenResult = null;
  }

  function refresh(options = {}) {
    const owner = sessionIdentity.preferences();
    if (disposed || !owner) { return Promise.resolve(false); }
    clearTimeout(searchTimer); searchTimer = null;
    const result = loadRequests(options, owner).finally(() => {
      if (pendingRefresh === result) { pendingRefresh = null; }
    });
    pendingRefresh = result;
    return result;
  }

  function refreshOnEntry(options = {}) {
    if (!isReady(getContext()) && searchTimer === null) { return pendingRefresh ?? refresh(options); }
  }

  async function loadRequests(options, owner) {
    const load = reads.begin('queue');
    const sequence = ++state.sequence;
    const focusContext = getContext();
    const catalog = libraryRevision;
    const focusAnchor = root.querySelector('#queue-title');
    const restoreRefresh = document.activeElement === dom.refresh && focusContext.activeView === 'queue' && focusAnchor?.isConnected;
    let focusMoved = false;
    const moved = () => { focusMoved = true; };
    if (restoreRefresh) {
      focusAnchor.focus();
      document.addEventListener('focusin', moved);
    }
    // A canceled authoritative reload still requires a read on navigation, while
    // accepted rows remain usable to open fresh details during that reload.
    finishLoading();
    state.refreshRequired = true;
    state.countState = 'loading'; renderCounts();
    dom.refresh.disabled = true;
    clearLoading = !options.silent ? announce('Loading authorized requests...') : null;
    try {
      const resolution = resolveScope(owner, { silent: focusContext.activeView !== 'queue' });
      const review = typeof resolution === 'string' ? null : await resolution;
      const acceptedScope = typeof resolution === 'string' ? resolution : review?.scope;
      if (typeof acceptedScope !== 'string' || disposed || !load.isCurrent() || !sessionIdentity.isCurrent(owner)) return false;
      const scope = owner.role === 'super_admin' ? acceptedScope : String(owner.organizationId);
      const query = queryFor(focusContext, scope);
      loadingQuery = JSON.stringify(query);
      const result = await request('/api/asap/staff/title-requests/queue', { method: 'POST', body: query, signal: load.signal });
      if (disposed || !load.isCurrent() || !sessionIdentity.isCurrent(owner) || focusContext.scope !== getContext().scope || focusContext.status !== getContext().status) return false;
      validateResult(result, query, owner);
      const publishLibraries = catalog === libraryRevision;
      if (review && !review.isCurrent()) { return false; }
      if (result.scope !== getContext().scope &&
          (!publishLibraries || focusContext !== getContext() || (!review && focusContext.activeView !== 'queue'))) { return false; }
      if (publishLibraries && (review || getContext().activeView === 'queue')) {
        acceptingScope = true;
        try { onScopeAccepted(result.scope); } finally { acceptingScope = false; }
      }
      acceptResult(result, query, sequence, owner, catalog, Boolean(review));
      return true;
    } catch (error) {
      if (!disposed && load.isCurrent() && sessionIdentity.isCurrent(owner) &&
          getContext().activeView === 'queue' && !options.silent && !isAbortError(error) && error.status !== 401) announce(error.message || 'Requests could not be loaded.', 'error');
      return false;
    } finally {
      document.removeEventListener('focusin', moved);
      if (!disposed && load.isCurrent()) {
        loadingQuery = null;
        // A staged grid can be superseded by Refresh while its rows remain busy.
        dom.refresh.disabled = false;
        if (state.countState === 'loading') { state.countState = 'unavailable'; renderCounts(); finishLoading(); }
        else if (getContext().activeView !== 'queue') finishLoading();
      }
      const currentContext = getContext();
      if (restoreRefresh && !focusMoved && !disposed && load.isCurrent() && sessionIdentity.isCurrent(owner) &&
          focusContext.activeView === 'queue' && currentContext.activeView === 'queue' &&
          currentContext.scope === focusContext.scope && currentContext.status === focusContext.status &&
          focusAnchor.isConnected && dom.refresh.isConnected && document.activeElement === focusAnchor) {
        dom.refresh.focus();
      }
      reads.finish('queue', load.token);
    }
  }

  function setLibraries(libraries) {
    if (!disposed) { libraryRevision++; populateLibraries(dom.scope, libraries, getContext().scope); }
  }
  function setStaff(staff) {
    if (disposed) return;
    claimsControl.setStaff(staff);
    if (!sessionIdentity.isCurrent(state.loadedOwner)) retireProjection();
    dom.scopeField.hidden = staff?.role !== 'super_admin';
    dom.scope.replaceChildren(element('option', { value: getContext().scope, text: staff?.role === 'super_admin' ? 'All libraries' : 'My library' }));
    resetQueueFilters(); updateStatusTabs();
  }

  function resetQueueFilters() {
    if (disposed) return;
    const changed = dom.search.value !== '' || dom.tag.value !== 'all' || dom.similar.value !== 'all';
    dom.search.value = '';
    dom.tag.value = 'all';
    dom.similar.value = 'all';
    if (changed) state.page = 1;
    claimsControl.sync();
    return changed;
  }

  function retireProjection() {
    if (disposed) return;
    state.requests = [];
    state.result = null;
    state.loadedQuery = null;
    state.loadedOwner = null;
    hiddenResult = null;
    state.countState = 'unavailable';
    state.stale = true;
    if (!acceptingScope) { invalidate(); cancelRefresh(); }
    renderCounts();
    state.grid?.destroy();
    // An older Grid.js render can finish after navigation; keep its container detached.
    dom.grid = detachGridContainer(dom.grid);
    state.grid = null;
    renderedResult = null;
    populateTags();
    renderGrid();
  }

  function markStale(scope = 'system') {
    if (!disposed && affectsProjection(scope, state.result?.scope ?? getContext().scope)) retireProjection();
  }

  function updateStatusTabs() {
    for (const tab of dom.statusTabs) {
      const selected = tab.dataset.status === getContext().status;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    dom.similarField.hidden = getContext().status !== 'suggestion';
    renderCounts();
  }

  function populateTags(selected = 'all') {
    const tags = [...(state.result?.workflowTags ?? [])].sort((first, second) => first.localeCompare(second));
    dom.tag.replaceChildren(element('option', { value: 'all', text: 'All tags' }));
    for (const tag of tags) dom.tag.append(element('option', { value: tag, text: tag }));
    dom.tag.value = tags.includes(selected) ? selected : 'all';
  }

  function scopeForLibraryOrAll(libraryOrgId) {
    const libraryScope = String(libraryOrgId);
    return [...dom.scope.options].some(option => option.value === libraryScope) ? libraryScope : 'all';
  }

  function queueColumns() {
    return [
      { label: 'Barcode', kind: 'patron', sort: 'barcode', value: request => request.barcode || 'Not recorded' },
      // The combined bibliographic column sorts by Title; Author has its own search shortcut.
      { label: 'Bibliographic details', kind: 'bibliographic', sort: 'title', value: request => request.title },
      { label: 'Format', kind: 'format', sort: 'format', value: request => request.formatLabel || request.format || 'Not recorded' },
      { label: 'Submitted', kind: 'submitted', sort: 'submitted', value: request => request.created || '' },
      { label: 'Library', kind: 'library', sort: 'library', value: request => request.libraryOrgName },
      { label: 'Claim', kind: 'claim', sort: 'claim', value: request => request.claimedByDisplayName || 'Unclaimed' },
      { label: 'Identifier', kind: 'identifier', sort: 'identifier', value: request => request.identifier || 'Not recorded' },
      { label: 'Actions', kind: 'actions', value: request => request.id }
    ];
  }

  function liveRow(event, owner, request) {
    return sessionIdentity.isCurrent(owner) && !disposed && !state.stale && state.requests.includes(request) &&
      sameQuery(getContext()) && getContext().activeView === 'queue' &&
      event.currentTarget.isConnected && dom.grid.contains(event.currentTarget);
  }

  function searchCatalog(request, mode, opener) {
    if (!polarisLookup) return;
    const owner = sessionIdentity.preferences(), projection = state.requests, context = getContext();
    lookupContext = {
      requestId: request.id, libraryOrgId: request.libraryOrgId, mode,
      query: mode === 'author' ? request.author || '' : request.title,
      title: request.title, author: request.author, actor: owner,
      // Grid research cannot apply draft edits. Direct actions require their own
      // authoritative, scoped preview and combined versioned server command.
      readOnly: true, canApply: false, returnFocus: opener, fallbackFocus: dom.refresh,
      directActions: ['suggestion', 'outstanding_purchase'].includes(request.status) &&
        request.capabilities?.allowedActions?.includes('catalogFound') &&
        request.capabilities.canChangeBib === true && request.capabilities.canEditIdentifier === true,
      onTitleChanged: () => requireRefresh(owner, request.libraryOrgId),
      onCommitted: async () => {
        if (!sessionIdentity.isCurrent(owner)) return false;
        const refreshed = await refresh({ silent: true });
        if (sessionIdentity.isCurrent(owner) && getContext().activeView === 'queue' &&
            getContext().scope === context.scope && getContext().status === context.status) dom.refresh.focus();
        return refreshed;
      },
      isCurrent: () => !disposed && !state.stale && state.requests === projection && sessionIdentity.isCurrent(owner) &&
        getContext().activeView === 'queue' && getContext().scope === context.scope && getContext().status === context.status && opener.isConnected
    };
    polarisLookup.open(lookupContext);
  }

  function formatCell(column, cell, row, owner) {
    const h = window.gridjs.h, request = state.requests.find(item => item.id === row.cells.at(-1).data);
    if (!request) return cell;
    const live = event => liveRow(event, owner, request);
    const glyph = name => h('i', { className: `fa fa-${name}`, 'aria-hidden': 'true' });
    if (column.kind === 'patron') {
      const name = [request.nameFirst, request.nameLast].filter(Boolean).join(' ') || 'Name not recorded';
      const url = researchRecordUrl(request.research, 'patron');
      return h('div', { className: 'request-patron-cell' }, [
        h('div', { className: 'request-patron-text' }, [
          url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: String(cell) }, String(cell)) : h('span', {}, cell),
          h('small', { className: 'request-cell-text', title: name }, name)
        ]),
        request.barcode?.trim() && onNewSuggestion ? h('button', {
          type: 'button', className: 'grid-new-suggestion',
          'aria-label': `New suggestion for patron ${request.barcode.trim()} from request ${request.id}`,
          title: `New suggestion for ${name}`,
          onClick: event => { if (live(event)) onNewSuggestion(request.barcode.trim(), event.currentTarget, request.id); }
        }, glyph('plus')) : null
      ]);
    }
    if (column.kind === 'bibliographic') {
      const url = new URL(window.location.href);
      url.searchParams.set('request', request.id);
      url.searchParams.set('stage', getContext().status);
      url.searchParams.set('scope', getContext().scope);
      const search = (mode, value) => h('button', { type: 'button', className: 'request-search-shortcut', disabled: !value?.trim(),
        'aria-label': `Search Polaris for ${mode}: ${value || 'Not recorded'}`, title: `Search Polaris for ${mode}: ${value || 'Not recorded'}`,
        onClick: event => { if (live(event)) searchCatalog(request, mode, event.currentTarget); }
      }, glyph('search'));
      const bibUrl = researchRecordUrl(request.research, 'bib', trustedBibId(request));
      const providers = externalResearchLinks(request, request.research);
      const promotionResult = request.status === 'outstanding_purchase' ? request.lastPromoterResult : null;
      const flags = [...new Set(request.requestTags)];
      const count = request.relatedRequests?.count;
      if (count > 0) flags.push(`${count} related request${count === 1 ? '' : 's'}`);
      return h('div', { className: 'request-bibliographic-cell' }, [
        h('div', { className: 'request-bibliographic-line' }, [
          h('a', { href: url.pathname + url.search, className: 'grid-open request-title-link request-cell-text', title: request.title,
            'data-request-id': request.id, 'aria-label': `Open request ${request.id}: ${request.title}`,
            onClick: event => {
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
              event.preventDefault(); if (live(event)) onOpen(request.id, event.currentTarget);
            }
          }, request.title), search('title', request.title)
        ]),
        h('div', { className: 'request-bibliographic-line request-author-line' }, [
          h('span', { className: 'request-cell-text', title: request.author || 'Author not recorded' }, request.author || 'Author not recorded'), search('author', request.author)
        ]),
        providers.length ? h('div', { className: 'request-provider-links' }, providers.map(({ label, url }) =>
          h('a', { href: url, target: '_blank', rel: 'noopener noreferrer',
            onClick: event => { if (!live(event)) event.preventDefault(); }
          }, [label, '\u00a0', glyph('external-link')]))) : null,
        bibUrl ? h('a', { className: 'request-bib-link', href: bibUrl, target: '_blank', rel: 'noopener noreferrer' }, `BIB ${request.bibid}`) : null,
        flags.length ? h('div', { className: 'tags request-row-flags' }, flags.map(flag => h('span', { className: 'tag' }, flag))) : null,
        promotionResult && promotionResult !== request.catalogLookup?.label
          ? h('small', { className: 'request-promotion-result' }, promotionResult) : null
      ]);
    }
    if (column.kind === 'submitted') {
      const date = new Date(cell);
      return cell && !Number.isNaN(date.getTime()) ? h('time', { dateTime: cell, title: dateTime(cell) }, [
        h('span', {}, date.toLocaleDateString()), h('small', {}, date.toLocaleTimeString())
      ]) : dateTime(cell);
    }
    if (column.kind === 'claim') return h('span', { className: `claim-label${request.claimedByStaffUserId === owner.id ? ' mine' : ''}`, title: cell }, cell);
    if (column.kind === 'identifier') {
      const lookup = request.catalogLookup;
      return h('div', {}, [
        h('span', { className: 'request-cell-text', title: cell }, cell),
        lookup && !(request.status === 'hold_placed' && lookup.code === 'polaris_bib_found')
          ? h('div', { className: 'tags request-row-flags' }, h('span', { className: 'tag' }, lookup.label)) : null,
        request.status === 'closed' ? h('small', {}, closeReasonLabel(request.closeReason)) : null
      ]);
    }
    if (column.kind !== 'actions') return cell;
    const actions = eligibleRowActions(request, owner);
    return h(RequestRowActions, { key: request.id, request, owner,
      id: request.id, actions, live, onOpen, fallback: dom.refresh });
  }

  function sortColumn(column, combine) {
    const previous = state.sort.find(item => item.column === column);
    const next = { column, direction: previous?.direction === 'asc' ? 'desc' : 'asc' };
    if (!combine) state.sort = [next];
    else if (!previous) state.sort = [...state.sort, next];
    else if (next.direction === 'asc') state.sort = state.sort.filter(item => item !== previous);
    else state.sort = state.sort.map(item => item === previous ? next : item);
    changeQuery({ keepPage: true });
  }

  function selectPage(page) {
    if (page === state.page) return;
    state.page = page;
    changeQuery({ keepPage: true });
  }

  function renderGrid() {
    if (disposed) return;
    if (state.loadedOwner && !sessionIdentity.isCurrent(state.loadedOwner)) { retireProjection(); return; }
    if (state.stale) { dom.grid.hidden = true; dom.empty.hidden = true; return; }
    if (!sameQuery(getContext()) || state.result === renderedResult && !gridNeedsRender) return;
    gridNeedsRender = false;
    renderedResult = state.result;
    closeLookup(); onRendered();
    dom.grid.setAttribute('aria-busy', 'true');
    const definitions = queueColumns();
    const rows = state.requests.map(request => definitions.map(column => column.value(request)));
    if (!state.grid) {
      const owner = state.loadedOwner;
      state.grid = createQueueGrid({
        columns: definitions.map(column => ({
          name: column.label, attributes: { 'data-request-column': column.kind, 'data-queue-sort': column.sort },
          formatter: (cell, row) => formatCell(column, cell, row, owner)
        })),
        data: rows, autoWidth: false, sort: false,
        language: { noRecordsFound: 'No requests match these filters.' }
      }, dom.grid, presentGrid, () => isReady(getContext()));
    } else state.grid.replaceRows(rows, 0, true);
  }

  function presentGrid(frame, _configuration, previousFocus) {
    const result = state.result;
    for (const header of frame.querySelectorAll('th[data-queue-sort]')) {
      const sort = state.loadedQuery.sort.find(item => item.column === header.dataset.queueSort);
      const direction = sort?.direction ?? 'neutral';
      header.classList.add('gridjs-th-sort');
      header.tabIndex = 0;
      header.append(element('button', { type: 'button', tabindex: -1, className: `gridjs-sort gridjs-sort-${direction}` }));
    }
    frame.classList.toggle('single-page', result.total <= result.pageSize);
    if (result.total) frame.querySelector('.gridjs-container').append(titleQueuePager(result, page => {
      if (state.result === result && frame.isConnected && sessionIdentity.isCurrent(state.loadedOwner)) selectPage(page);
    }));
    dom.grid.hidden = result.total === 0;
    dom.empty.hidden = result.total !== 0 || !isReady(getContext());
    labelGrid(frame, 'Title requests');
    finishLoading();
    if (previousFocus && document.activeElement === document.body && getContext().activeView === 'queue') {
      let target = dom.refresh;
      if (result.total > 0) {
        const column = previousFocus.closest('th[data-queue-sort]')?.dataset.queueSort;
        const header = column && frame.querySelector(`th[data-queue-sort="${column}"]`);
        if (previousFocus.matches('.gridjs-wrapper')) target = frame.querySelector('.gridjs-wrapper');
        else if (header) target = previousFocus.tagName === 'BUTTON' ? header.querySelector('button') : header;
        else if (result.total > result.pageSize) {
          target = [...frame.querySelectorAll('.gridjs-pages button:enabled')].find(item => item.title === previousFocus.title) ??
            frame.querySelector('.gridjs-currentPage');
        }
      }
      target?.focus({ preventScroll: true });
    }
  }

  root.addEventListener('click', event => {
    const header = event.target.closest('thead th[data-queue-sort]');
    if (header && dom.grid.contains(header) && state.result?.status === getContext().status && sessionIdentity.isCurrent(state.loadedOwner)) {
      sortColumn(header.dataset.queueSort, event.shiftKey);
    }
  }, { capture: true, signal: events.signal });
  root.addEventListener('click', event => {
    if (event.defaultPrevented || event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        event.target.closest('a, button, input, select, textarea, summary, [popover], [role="button"], [contenteditable]')) return;
    const row = event.target.closest('tr');
    if (!row || !dom.grid.contains(row)) return;
    const link = row.querySelector('.request-title-link');
    const request = state.requests.find(item => item.id === link?.dataset.requestId);
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && row.contains(selection.anchorNode)) return;
    if (request && liveRow({ currentTarget: link }, sessionIdentity.preferences(), request)) onOpen(request.id, link);
  }, { signal: events.signal });
  dom.refresh.addEventListener('click', () => { onExplicitRefresh(); void refresh(); }, { signal: events.signal });
  dom.scope.addEventListener('change', async () => {
    const scope = dom.scope.value;
    dom.scope.value = getContext().scope;
    await onScopeIntent(scope);
    dom.scope.value = getContext().scope;
  }, { signal: events.signal });
  bindStatusTabs(dom.statusTabs, 'status', onStatusIntent, events.signal);
  renderCounts();
  dom.search.addEventListener('input', () => changeQuery({ debounce: true }), { signal: events.signal });
  for (const input of [dom.tag, dom.similar]) input.addEventListener('change', () => changeQuery(), { signal: events.signal });
  return {
    refresh, prepare, invalidate, markStale, requireRefresh, render: renderGrid, setStaff, setLibraries,
    isReady,
    find: id => state.requests.find(item => item.id === id), sequence: () => state.sequence,
    libraryScope: scopeForLibraryOrAll,
    quickCreateFocusReturn: id => {
      const request = state.requests.find(item => item.id === id);
      return focusPort({ grid: () => dom.grid,
        label: `New suggestion for patron ${request?.barcode?.trim() || ''} from request ${id}`,
        selector: '.grid-new-suggestion', fallback: dom.refresh, sessionIdentity, getContext, copy: false });
    },
    libraries: () => [...dom.scope.options].filter(option => option.value !== 'all')
      .map(option => Object.freeze({ id: option.value, name: option.textContent })),
    focusReturn: (id, fallback) => focusPort({ grid: () => dom.grid, label: `Open request ${id}`, fallback, sessionIdentity, getContext }),
    activate({ previous }) {
      if (disposed) { return; }
      if (previous !== 'queue') {
        resetQueueFilters();
        if (isReady(getContext()) && gridNeedsRender) { renderGrid(); }
        if (hiddenResult && isReady(getContext())) { presentResult(hiddenResult); }
      }
      updateStatusTabs();
    },
    deactivate: invalidate,
    refreshOnEntry,
    contextChanged(next, previous) {
      if (disposed) return;
      dom.scope.value = next.scope;
      if (next.status !== previous.status || next.scope !== previous.scope) {
        if (!acceptingScope) { invalidate(); cancelRefresh(); }
        resetQueueFilters(); state.sort = []; state.page = 1;
        if (next.scope !== previous.scope) retireProjection();
        else {
          state.refreshRequired = true; state.countState = 'loading';
          suspendRows();
        }
        updateStatusTabs();
      } else if (next.activeView !== previous.activeView) {
        renderCounts();
      }
    },
    preferencesChanged() { if (disposed) { return; } claimsControl.sync(); if (!sameQuery(getContext())) changeQuery(); },
    clear: retireProjection,
    signedOut() { if (disposed) return; claimsControl.setStaff(null); retireProjection(); },
    dispose() { if (disposed) return; disposed = true; claimsControl.dispose(); gridAccessibility.disconnect(); events.abort(); invalidate(); cancelRefresh(); state.countState = 'unavailable'; renderNavigationCount(); dom.empty.hidden = true; state.grid?.destroy?.(); state.grid = null; dom.grid = detachGridContainer(dom.grid); state.requests = []; }
  };
}

export function createCopyQueue({ root, sessionIdentity, claimsFilter, getContext, announce,
  onExplicitRefresh = () => {},
  onOpen, onScopeIntent, onStatusIntent, onScopeAccepted, onLibraries, onRefreshed, onRendered, recovery,
  resolveScope = () => getContext().scope,
  request = authorizedJson }) {
  const dom = {
    additionalCopyStatusTabs: [...root.querySelectorAll('#additional-copy-status-tabs [data-copy-status]')],
    additionalCopyScopeField: root.querySelector('#additional-copy-scope-field'),
    additionalCopyScope: root.querySelector('#additional-copy-library-scope'),
    additionalCopySearch: root.querySelector('#additional-copy-search'),
    additionalCopyClaim: root.querySelector('#additional-copy-claim-filter'),
    additionalCopyRefresh: root.querySelector('#refresh-additional-copies'),
    additionalCopySummary: root.querySelector('#additional-copy-summary'),
    additionalCopyGrid: root.querySelector('#additional-copy-grid'),
    additionalCopyEmpty: root.querySelector('#additional-copy-empty'),
    additionalCopyCreateReview: root.querySelector('#additional-copy-create-review'),
    additionalCopyCreateReviewSummary: root.querySelector('#additional-copy-create-review-summary'),
    additionalCopyCreateReviewDone: root.querySelector('#additional-copy-create-review-done'),
  };
  const state = { additionalCopies: [], additionalCopyGrid: null, loadedContext: null, loadedOwner: null, stale: true };
  const reads = createLatestLoad();
  const events = new window.AbortController();
  const claimsControl = claimsFilter.bind(dom.additionalCopyClaim, () => renderAdditionalCopyGrid());
  const openers = new WeakMap();
  const gridAccessibility = bindGridAccessibility(root, () => dom.additionalCopyGrid, events.signal);
  let disposed = false, acceptingScope = false, targetGeneration = 0, renderGeneration = 0;
  const columns = [
    { name: 'Title / Author', kind: 'title', width: '32%', value: task => task.title || '' },
    { name: 'BIB / Format', kind: 'bib', width: '12%', value: task => task.bibid ?? '' },
    { name: 'Library', kind: 'library', width: '15%', value: task => task.libraryOrgName || '' },
    { name: 'Staff', kind: 'staff', width: '20%', value: task => task.claimedByDisplayName || 'Unclaimed' },
    { name: 'Timing', kind: 'timing', width: '21%', value: task => task.created || '' },
    { name: 'Action', kind: 'action', width: '150px' }
  ];

  const unavailable = 'Additional-copy tasks unavailable. Refresh to load current tasks.';
  function setStatus(message) {
    dom.additionalCopySummary.textContent = message;
    dom.additionalCopySummary.hidden = !message;
  }

  function invalidate() {
    targetGeneration++; reads.begin('queue-target').abort(); reads.begin('queue').abort();
    if (!disposed) {
      dom.additionalCopyRefresh.disabled = false;
      if (state.stale) setStatus(unavailable);
    }
  }

  async function prepare(context) {
    const owner = sessionIdentity.preferences(), load = reads.begin('queue-target'), ticket = ++targetGeneration;
    const live = () => !disposed && !load.signal.aborted && ticket === targetGeneration && sessionIdentity.isCurrent(owner);
    try {
      const scope = owner.role === 'super_admin' ? context.scope : String(owner.organizationId);
      const result = await request(`/api/asap/staff/additional-copies?scope=${encodeURIComponent(scope)}&status=${encodeURIComponent(context.additionalCopyStatus)}`, { signal: load.signal });
      if (!live()) return null;
      return { scope: result.scope, isCurrent: live, accept: () => acceptResult(result, owner) };
    } finally { reads.finish('queue-target', load.token); }
  }

  function acceptResult(result, owner, evidence = null) {
    if (disposed || !sessionIdentity.isCurrent(owner) || result.scope !== getContext().scope) return false;
    state.additionalCopies = Object.freeze(Array.isArray(result.items) ? result.items.map(item => Object.freeze({ ...item })) : []);
    state.loadedContext = Object.freeze({ scope: result.scope, status: getContext().additionalCopyStatus });
    state.loadedOwner = owner;
    state.stale = false;
    setStatus('');
    if (sessionIdentity.actor()?.role === 'super_admin') { setLibraries(result.availableLibraries); onLibraries(result.availableLibraries); }
    const reviewReady = evidence && recovery.loaded(evidence, { scope: result.scope, status: result.status });
    if (reviewReady) dom.additionalCopySearch.value = '';
    renderAdditionalCopyGrid(); onRefreshed({ items: state.additionalCopies, context: state.loadedContext });
    return reviewReady;
  }

  async function refresh(options = {}) {
    const owner = sessionIdentity.preferences();
    if (disposed || !owner) return false;
    const load = reads.begin('queue');
    const wasReviewReady = recovery.current()?.reviewReady;
    const evidence = recovery.begin();
    dom.additionalCopyRefresh.disabled = true;
    if (state.stale) setStatus('Loading authorized tasks...');
    if (wasReviewReady) renderAdditionalCopyGrid();
    const clearLoading = !options.silent ? announce('Loading authorized additional-copy tasks...') : null;
    try {
      const resolution = resolveScope(owner);
      const acceptedScope = typeof resolution === 'string' ? resolution : (await resolution)?.scope;
      if (!acceptedScope || disposed || !load.isCurrent() || !sessionIdentity.isCurrent(owner)) return false;
      const context = getContext();
      const scope = owner.role === 'super_admin' ? acceptedScope : String(owner.organizationId);
      const result = await request(`/api/asap/staff/additional-copies?scope=${encodeURIComponent(scope)}&status=${encodeURIComponent(context.additionalCopyStatus)}`, { signal: load.signal });
      if (disposed || !load.isCurrent() || !sessionIdentity.isCurrent(owner) || context.scope !== getContext().scope || context.additionalCopyStatus !== getContext().additionalCopyStatus) return false;
      acceptingScope = true;
      try { onScopeAccepted(result.scope); } finally { acceptingScope = false; }
      const reviewReady = acceptResult(result, owner, evidence);
      if (!options.silent && reviewReady) announce('Open additional-copy tasks loaded. Review the matching tasks and acknowledge the review before trying again.');
      return true;
    } catch (error) {
      if (!disposed && load.isCurrent() && sessionIdentity.isCurrent(owner) && !isAbortError(error) && error.status !== 401) {
        setStatus(unavailable);
        if (!options.silent) announce(error.message || 'Additional-copy tasks could not be loaded.', 'error');
      }
      return false;
    } finally {
      if (typeof clearLoading === 'function') clearLoading();
      if (!disposed && load.isCurrent()) {
        dom.additionalCopyRefresh.disabled = false;
        if (state.stale) setStatus(unavailable);
      }
      reads.finish('queue', load.token);
    }
  }

  function setLibraries(libraries) { if (!disposed) populateLibraries(dom.additionalCopyScope, libraries, getContext().scope); }
  function setStaff(staff) {
    if (disposed) return;
    claimsControl.setStaff(staff);
    if (!sessionIdentity.isCurrent(state.loadedOwner)) retireProjection();
    dom.additionalCopyScopeField.hidden = staff?.role !== 'super_admin';
    dom.additionalCopyScope.replaceChildren(element('option', { value: getContext().scope, text: staff?.role === 'super_admin' ? 'All libraries' : 'My library' }));
    resetAdditionalCopyFilters(); updateAdditionalCopyStatusTabs(); dom.additionalCopyCreateReview.hidden = true;
  }

  function resetAdditionalCopyFilters() {
    if (disposed) return;
    dom.additionalCopySearch.value = '';
    claimsControl.sync();
  }

  function retireProjection() {
    if (disposed) return;
    state.additionalCopies = [];
    state.loadedContext = null;
    state.loadedOwner = null;
    state.stale = true;
    if (!acceptingScope) invalidate();
    state.additionalCopyGrid?.destroy?.();
    // An older Grid.js render can finish after the scope changes; keep its container detached.
    dom.additionalCopyGrid = detachGridContainer(dom.additionalCopyGrid);
    state.additionalCopyGrid = null;
    renderAdditionalCopyGrid();
  }

  function markStale(scope = 'system') {
    if (!disposed && affectsProjection(scope, state.loadedContext?.scope ?? getContext().scope)) retireProjection();
  }

  function updateAdditionalCopyStatusTabs() {
    for (const tab of dom.additionalCopyStatusTabs) {
      const selected = tab.dataset.copyStatus === getContext().additionalCopyStatus;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
  }

  function filteredAdditionalCopies() {
    const query = dom.additionalCopySearch.value.trim().toLocaleLowerCase();
    const claim = claimsFilter.value();
    return state.additionalCopies.filter(request => {
      const mine = request.claimedByStaffUserId === sessionIdentity.preferences()?.id;
      const unclaimed = !request.claimedByStaffUserId;
      if (claim === 'mine' && !mine) return false;
      if (claim === 'unclaimed' && !unclaimed) return false;
      if (claim === 'mine_unclaimed' && !mine && !unclaimed) return false;
      if (!query) return true;
      return [request.title, request.author, request.bibid, request.identifier,
        request.publication, request.libraryOrgName, request.claimedByDisplayName]
        .filter(Boolean)
        .some(value => String(value).toLocaleLowerCase().includes(query));
    });
  }

  function liveCopyRow(model, control) {
    const context = getContext();
    return !disposed && !state.stale && sessionIdentity.isCurrent(model.owner) &&
      model.generation === renderGeneration && state.additionalCopies.includes(model.task) &&
      context.activeView === 'additional-copies' && context.scope === model.context.scope &&
      context.additionalCopyStatus === model.context.status && model.task.status === context.additionalCopyStatus &&
      control.isConnected && dom.additionalCopyGrid.contains(control);
  }

  function openCopy(opener) {
    const model = openers.get(opener);
    if (model && liveCopyRow(model, opener)) onOpen(String(model.task.id), opener);
  }

  function formatCopyCell(column, model) {
    const h = window.gridjs.h, task = model.task;
    const text = (value, className = '') => h('span', { className: `additional-copy-text ${className}`, title: value }, value);
    const secondary = value => text(value, 'additional-copy-secondary');
    let content;
    if (column.kind === 'title') {
      content = [text(task.title || 'Title not recorded', 'additional-copy-title'),
        secondary(task.author || 'Author not recorded'),
        task.notes?.trim() ? h('span', { className: 'tag additional-copy-notes' }, 'Notes') : null];
    } else if (column.kind === 'bib') {
      const url = researchRecordUrl(task.research, 'bib', trustedBibId(task));
      content = [url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer',
        onClick: event => { if (!liveCopyRow(model, event.currentTarget)) event.preventDefault(); }
      }, String(task.bibid)) : text(String(task.bibid ?? 'Not recorded')),
      secondary(task.formatLabel || task.format || 'Not recorded')];
    } else if (column.kind === 'library') {
      content = [text(task.libraryOrgName || 'Library not recorded')];
    } else if (column.kind === 'staff') {
      content = [text(task.claimedByDisplayName || 'Unclaimed', `claim-label${task.claimedByStaffUserId === model.owner?.id ? ' mine' : ''}`),
        secondary(`Created by: ${task.createdByUsername || 'Not recorded'}`)];
    } else if (column.kind === 'timing') {
      const date = new Date(task.created);
      const timeout = task.status !== 'open' ? '—' : task.timeoutContext
        ? timeoutLabel(task.timeoutContext.enabled, task.timeoutContext.days) : 'Unavailable';
      content = [task.created && !Number.isNaN(date.getTime())
        ? h('time', { dateTime: task.created, title: dateTime(task.created) }, [
          h('span', {}, date.toLocaleDateString()), h('span', {}, date.toLocaleTimeString())
        ]) : text(dateTime(task.created)), secondary(`Task timeout: ${timeout}`)];
    } else {
      return h('button', { type: 'button', className: 'grid-open additional-copy-open',
        'data-copy-id': String(task.id), 'aria-label': `Open additional-copy task ${task.id}: Open details`,
        ref: node => { if (node) openers.set(node, model); },
        onClick: event => openCopy(event.currentTarget)
      }, 'Open details');
    }
    return h('div', { className: 'additional-copy-cell' }, [
      h('span', { className: 'additional-copy-card-label', 'aria-hidden': 'true' }, column.name), ...content
    ]);
  }

  function renderAdditionalCopyGrid() {
    if (disposed) return;
    if (state.loadedOwner && !sessionIdentity.isCurrent(state.loadedOwner)) { retireProjection(); return; }
    const generation = ++renderGeneration;
    const owner = sessionIdentity.preferences();
    onRendered();
    const uncertainCreation = recovery.current();
    const reviewReady = !state.stale && Boolean(uncertainCreation?.reviewReady) && !uncertainCreation.reviewed &&
      getContext().additionalCopyStatus === 'open' &&
      (getContext().scope === 'all' || String(getContext().scope) === String(uncertainCreation.libraryOrgId));
    dom.additionalCopyCreateReview.hidden = !reviewReady;
    if (reviewReady) {
      const matching = state.additionalCopies.filter(item =>
        String(item.libraryOrgId) === String(uncertainCreation.libraryOrgId) &&
        item.bibid === uncertainCreation.bibid);
      const ids = matching.map(item => item.id).join(', ');
      dom.additionalCopyCreateReviewSummary.textContent =
        matching.length === 0
          ? `Creation for BIB ${uncertainCreation.bibid} could not be confirmed. No matching open task is visible yet. Review the list before retrying; a retry will use the original request version so a completed earlier creation cannot be duplicated.`
          : `Creation for BIB ${uncertainCreation.bibid} could not be confirmed. Review the ${matching.length} matching open task${matching.length === 1 ? '' : 's'} for this library before creating another: ${ids}.`;
      const visible = new Set(filteredAdditionalCopies().map(item => item.id));
      if (matching.some(item => !visible.has(item.id))) {
        dom.additionalCopyCreateReviewSummary.append(' Some matching tasks are hidden by the current filters. Choose All claims and clear the search to review the complete list.');
      }
    }
    const requests = filteredAdditionalCopies();
    dom.additionalCopyEmpty.hidden = state.stale || requests.length !== 0;
    if (state.stale) return;
    // Every cell carries the same immutable task identity and accepted context.
    // Neither formatting nor activation depends on a column position or display text.
    const rows = requests.map(task => {
      const model = Object.freeze({ task, owner, context: state.loadedContext, generation });
      return columns.map(() => model);
    });
    if (!state.additionalCopyGrid) {
      state.additionalCopyGrid = createQueueGrid({
        columns: columns.map(column => ({ id: column.kind, name: column.name, width: column.width,
          attributes: { 'data-copy-column': column.kind },
          sort: column.value ? { compare: (a, b) => String(column.value(a.task)).localeCompare(String(column.value(b.task)),
            undefined, { numeric: column.kind === 'bib' }) } : false,
          formatter: model => formatCopyCell(column, model)
        })),
        data: rows,
        // Keep sizing headers from replacing the live Sort processor during a render; every column has a width.
        autoWidth: false,
        sort: true,
        pagination: { limit: 25, summary: true },
        language: { noRecordsFound: 'No additional-copy tasks match these filters.' }
      }, dom.additionalCopyGrid);
    } else {
      state.additionalCopyGrid.replaceRows(rows);
    }
  }

  root.addEventListener('click', event => {
    if (event.defaultPrevented || event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        event.target.closest('a, button, input, select, textarea, label, summary, [popover], [role="button"], [role="link"], [tabindex], [contenteditable]')) return;
    const row = event.target.closest('tbody tr');
    if (!row || !dom.additionalCopyGrid.contains(row)) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed &&
        (row.contains(selection.anchorNode) || row.contains(selection.focusNode))) return;
    const opener = row.querySelector('.additional-copy-open');
    if (opener) openCopy(opener);
  }, { signal: events.signal });
  dom.additionalCopyRefresh.addEventListener('click', () => { onExplicitRefresh(); void refresh(); }, { signal: events.signal });
  dom.additionalCopyScope.addEventListener('change', async () => {
    const scope = dom.additionalCopyScope.value;
    dom.additionalCopyScope.value = getContext().scope;
    await onScopeIntent(scope);
    dom.additionalCopyScope.value = getContext().scope;
  }, { signal: events.signal });
  bindStatusTabs(dom.additionalCopyStatusTabs, 'copyStatus', onStatusIntent, events.signal);
  dom.additionalCopySearch.addEventListener('input', renderAdditionalCopyGrid, { signal: events.signal });
  dom.additionalCopyCreateReviewDone.addEventListener('click', () => {
    if (!recovery.acknowledge()) return;
    renderAdditionalCopyGrid(); dom.additionalCopyRefresh.focus();
    announce('Additional-copy task list reviewed. You can open the request again if another task is needed.', 'success');
  }, { signal: events.signal });
  return {
    refresh, prepare, invalidate, render: renderAdditionalCopyGrid, resetFilters: resetAdditionalCopyFilters, setStaff, setLibraries,
    isReady: context => !state.stale && state.loadedContext?.scope === context.scope && state.loadedContext?.status === context.additionalCopyStatus && sessionIdentity.isCurrent(state.loadedOwner),
    find: id => state.additionalCopies.find(item => item.id === id),
    markStale,
    focusReturn: id => focusPort({ grid: () => dom.additionalCopyGrid, label: `Open additional-copy task ${id}`, fallback: dom.additionalCopyRefresh, sessionIdentity, getContext, copy: true }),
    activate({ previous }) { if (disposed) return; if (previous !== 'additional-copies') resetAdditionalCopyFilters(); updateAdditionalCopyStatusTabs(); },
    deactivate: invalidate,
    refreshOnEntry() { if (state.stale || !sessionIdentity.isCurrent(state.loadedOwner) || state.loadedContext?.scope !== getContext().scope || state.loadedContext?.status !== getContext().additionalCopyStatus) return refresh(); },
    contextChanged(next, previous) {
      if (disposed) return;
      dom.additionalCopyScope.value = next.scope;
      if (next.additionalCopyStatus !== previous.additionalCopyStatus) { resetAdditionalCopyFilters(); updateAdditionalCopyStatusTabs(); retireProjection(); }
      if (next.scope !== previous.scope) { resetAdditionalCopyFilters(); retireProjection(); }
    },
    preferencesChanged() { if (disposed) return; claimsControl.sync(); if (state.loadedContext) renderAdditionalCopyGrid(); },
    clear: retireProjection,
    signedOut() { if (disposed) return; claimsControl.setStaff(null); retireProjection(); dom.additionalCopyCreateReview.hidden = true; },
    dispose() { if (disposed) return; disposed = true; claimsControl.dispose(); gridAccessibility.disconnect(); events.abort(); invalidate(); state.additionalCopyGrid?.destroy?.(); state.additionalCopyGrid = null; dom.additionalCopyGrid = detachGridContainer(dom.additionalCopyGrid); state.additionalCopies = []; }
  };
}
