import { authorizedJson, isAbortError } from './http.js';
import { createLatestLoad } from '../../shared/latest-load.js';
import { confirmAction, cancelConfirmations } from './confirmation.js';

const titleStages = ['suggestion', 'outstanding_purchase', 'pending_hold', 'hold_placed', 'closed'];

// Ports describe owner policies and lifecycle. Navigation never inspects forms.
export function createNavigationController({ router, sessionIdentity, detailHost, getFeatures, views,
  announce, present, closeTransient, onInvalidate, onContextChanged, beforeDeparture = () => {}, request = authorizedJson }) {
  let context = Object.freeze({ scope: 'all', status: 'suggestion', additionalCopyStatus: 'open', activeView: 'queue' });
  let generation = 0;
  let disposed = false;
  let catalogStale = false;
  let departureRevision = 0;
  const reads = createLatestLoad();

  function inspect(options) {
    return getFeatures().filter(feature => options[feature.key] !== false)
      .map(feature => ({ feature, inspection: feature.inspectDeparture() }));
  }

  function sameInspections(previous, current, includeDrafts = true) {
    return current.length === previous.length && current.every(({ feature, inspection }, index) => {
      const prior = previous[index];
      return feature.key === prior.feature.key && feature.inspectDeparture === prior.feature.inspectDeparture &&
        inspection.owner === prior.inspection.owner && (!includeDrafts ||
          inspection.dirty === prior.inspection.dirty && inspection.stamp === prior.inspection.stamp &&
          inspection.blocked === prior.inspection.blocked);
    });
  }

  async function gather(inspections, options, isCurrent, prior = null) {
    if (!isCurrent() || router.busy()) return null;
    for (const { feature, inspection } of inspections) {
      if (inspection.blocked) {
        (feature.reportBlocked || (message => announce(message, 'warning')))(inspection.message);
        return null;
      }
    }
    const warnings = inspections.filter(({ feature, inspection }) => inspection.dirty &&
      (!prior?.has(feature.key) || prior.get(feature.key) !== inspection.stamp));
    const unchanged = () => isCurrent() && !router.busy() && sameInspections(inspections, inspect(options));
    if (warnings.length && !await confirmAction({ title: 'Discard unsaved changes?',
      message: [...new Set(warnings.map(({ inspection }) => inspection.confirmMessage))].join('\n\n'),
      confirmLabel: 'Discard changes', cancelLabel: 'Keep editing', tone: 'danger', isCurrent: unchanged })) return null;
    if (!unchanged()) return null;
    return new Map(inspections.filter(({ inspection }) => inspection.dirty)
      .map(({ feature, inspection }) => [feature.key, inspection.stamp]));
  }

  // Consent is evidence about these owners and drafts, never an early discard.
  // The opaque handle is single-use; even commit re-inspects pending commands.
  async function prepareDeparture(options = {}, { origin, searchIsCurrent } = {}) {
    beforeDeparture();
    options = { ...options };
    const source = context, ticket = generation, actor = sessionIdentity.actor(), revision = ++departureRevision;
    const inspections = inspect(options);
    let committed = false;
    const isCurrent = () => !disposed && !committed && revision === departureRevision && generation === ticket &&
      context === source && sessionIdentity.actor() === actor && (!origin || router.isCurrent(origin)) &&
      (!searchIsCurrent || searchIsCurrent());
    if (origin && !router.isCurrent(origin)) {
      // The mounted view still owns the return entry during Back or Forward.
      // Recover it before preparing the link, even if opening fails or is cancelled.
      reads.begin('route').abort();
      await router.reject();
    }
    let permission = await gather(inspections, options, isCurrent), accepted = inspections;
    if (!permission || !isCurrent()) return null;
    async function revalidate() {
      if (!isCurrent()) return false;
      const current = inspect(options);
      if (!sameInspections(inspections, current, false)) return false;
      const consent = await gather(current, options, isCurrent, permission);
      if (!consent || !isCurrent()) return false;
      permission = consent; accepted = current;
      return true;
    }
    return Object.freeze({ isCurrent, revalidate,
      commit() {
        // No await or UI here: discard and target activation share one commit.
        if (!isCurrent() || router.busy() || !sameInspections(accepted, inspect(options)) ||
            accepted.some(({ inspection }) => inspection.blocked)) return false;
        committed = true;
        for (const { feature } of inspections) feature.discardDeparture?.();
        return true;
      }
    });
  }

  async function allow(options = {}) {
    const departure = await prepareDeparture(options);
    return Boolean(departure && await departure.revalidate() && departure.commit());
  }

  function invalidate() {
    generation += 1;
    cancelConfirmations();
    reads.begin('route').abort();
    reads.begin('operational-catalog').abort();
    onInvalidate();
    return generation;
  }

  function align(changes) {
    const previous = context;
    context = Object.freeze({ ...context, ...changes });
    onContextChanged(context, previous);
  }

  function syncQueueRoute() {
    if (!['queue', 'additional-copies'].includes(context.activeView)) return;
    router.replaceAcceptedQueue(context.activeView === 'additional-copies' ? 'additional_copies' : context.status,
      { scope: context.scope, copyStatus: context.additionalCopyStatus });
  }

  function queueScopeAccepted(scope) {
    if (disposed || !sessionIdentity.actor() || !scope) return;
    catalogStale = false;
    if (context.scope === scope) return;
    align({ scope }); syncQueueRoute();
  }

  function organizationCatalogChanged(change) {
    if (disposed || !sessionIdentity.actor()) return;
    // Invalidation cancels the route owner that would normally reject this traversal.
    if (context.activeView === 'settings' && !router.busy() && router.snapshot()?.href !== window.location.href) {
      router.reject();
    }
    invalidate(); catalogStale = true;
    if (sessionIdentity.actor().role === 'super_admin' && change?.active === false && String(change.id) === context.scope) {
      align({ scope: 'all' }); syncQueueRoute();
    }
  }

  function resolveOperationalScope(owner, options) {
    if (disposed || !sessionIdentity.isCurrent(owner)) return null;
    if (!catalogStale || owner.role !== 'super_admin') return context.scope;
    return reviewOperationalCatalog(owner, options);
  }

  async function reviewOperationalCatalog(owner, { silent = false } = {}) {
    const load = reads.begin('operational-catalog');
    const source = context, revision = departureRevision, ticket = generation;
    const isCurrent = () => !disposed && source === context && revision === departureRevision &&
      ticket === generation && sessionIdentity.isCurrent(owner);
    try {
      const result = await request('/api/asap/staff/organizations', { signal: load.signal });
      if (!load.isCurrent() || !isCurrent()) return null;
      const libraries = (result?.data ?? result).filter(item => Number(item.id) > 1 && item.organizationCodeId === 2 && item.isActive);
      return { libraries, isCurrent, scope: libraries.some(item => String(item.id) === source.scope) ? source.scope : 'all' };
    } catch (error) {
      if (!silent && !disposed && load.isCurrent() && sessionIdentity.isCurrent(owner) && !isAbortError(error) && error.status !== 401) {
        announce('Operational libraries could not be reviewed. Refresh to load current requests.', 'error');
      }
      return null;
    } finally { reads.finish('operational-catalog', load.token); }
  }

  function detailUpdated(request, copy = false) {
    if (disposed || !sessionIdentity.actor()) return;
    if (copy && ['open', 'closed'].includes(request.status)) align({ additionalCopyStatus: request.status });
    else if (!copy && titleStages.includes(request.status)) align({ status: request.status });
    syncQueueRoute();
  }

  function activate(name, { focusHeading = true } = {}) {
    const previous = context.activeView;
    if (previous !== name) views[previous]?.deactivate?.();
    align({ activeView: name });
    present(name, { focusHeading });
    views[name]?.activate?.({ context, previous, panel: name === 'settings' ? router.requested().panel || undefined : undefined });
  }

  async function reviewCachedQueue(name, target, departure) {
    if (name !== 'queue' || context.activeView === 'queue' || !views.queue.isReady(target)) return true;
    try {
      return Boolean(await views.queue.reviewSession(sessionIdentity.preferences()));
    } catch (error) {
      if (departure.isCurrent() && !isAbortError(error) && error.status !== 401) {
        announce(error.message || 'The current staff session could not be verified.', 'error');
      }
      return false;
    }
  }

  function writeStage(name, replace = false) {
    const stage = name === 'additional-copies' ? 'additional_copies'
      : ['settings', 'profile', 'analytics', 'operations', 'search'].includes(name) ? name : context.status;
    if (name === 'settings' && !replace) {
      router.pushSettingsRoute(views.settings.currentScope(), views.settings.currentPanel());
    } else {
      router[replace ? 'replaceStage' : 'pushStage'](stage, { scope: context.scope, copyStatus: context.additionalCopyStatus,
        operations: name === 'operations' ? views.operations.currentRoute?.() : undefined });
    }
    router.remember();
  }

  async function switchView(name, updateUrl = true) {
    if (!sessionIdentity.actor() || !views[name] ||
        ['settings', 'operations'].includes(name) && !['admin', 'super_admin'].includes(sessionIdentity.actor().role)) return false;
    const previous = context.activeView;
    if (updateUrl && previous === name) {
      const closed = views[name].closeOverlay?.();
      if (closed !== undefined && closed !== null) return closed;
    }
    const departure = updateUrl && previous !== name ? await prepareDeparture() : null;
    if (updateUrl && previous !== name && !departure) return false;
    if (departure && name === 'settings' && !views.settings.isReady()) {
      return enterSettings(previous, departure);
    }
    if (updateUrl && catalogStale && ['queue', 'additional-copies'].includes(name) && sessionIdentity.actor().role === 'super_admin') {
      return enterReviewedQueue(name, previous, sessionIdentity.preferences(), departure || await prepareDeparture());
    }
    if (departure) {
      if (!await reviewCachedQueue(name, context, departure) || !await departure.revalidate() || !departure.commit()) return false;
      closeTransient(); invalidate();
    }
    activate(name);
    if (updateUrl && previous !== name) writeStage(name);
    if (updateUrl) void views[name]?.refreshOnEntry?.({ context, previous });
    return true;
  }

  async function enterReviewedQueue(name, previous, owner, departure) {
    if (!departure) return;
    // This departure now owns catalog review, including any outstanding hidden title read.
    views.queue.markStale();
    const review = await reviewOperationalCatalog(owner);
    if (!review || !sessionIdentity.isCurrent(owner) || !await departure.revalidate() || !departure.commit()) return false;
    closeTransient(); invalidate();
    queueScopeAccepted(review.scope);
    views.queue.setLibraries(review.libraries);
    activate(name);
    if (previous !== name) writeStage(name);
    await views[name]?.refreshOnEntry?.({ context, previous });
    return true;
  }

  async function enterSettings(previous, departure) {
    const target = await views.settings.prepare(views.settings.currentScope(), departure.isCurrent);
    if (!target?.isCurrent() || !await departure.revalidate() || !target.isCurrent() || !departure.commit()) return false;
    closeTransient(); invalidate(); target.accept(); activate('settings');
    if (previous !== 'settings') writeStage('settings');
    return true;
  }

  async function changeQueueContext(name, changes) {
    if (!sessionIdentity.actor() || !['queue', 'additional-copies'].includes(name)) return false;
    const same = Object.entries(changes).every(([key, value]) => context[key] === value);
    if (same) { departureRevision++; return true; }
    if (!await allow()) return false;
    closeTransient(); invalidate(); align(changes);
    writeStage(name);
    if (name !== 'queue' || Object.hasOwn(changes, 'scope') || !views.queue.isReady(context)) {
      void views[name].refresh?.({ silent: name === 'queue' && !Object.hasOwn(changes, 'scope') });
    }
    return true;
  }

  async function validate(route, signal, owner, departure) {
    let stage = route.stage;
    let warning = '';
    let organizations = null;
    const admin = ['admin', 'super_admin'].includes(owner.role);
    if (['settings', 'operations'].includes(stage) && !admin) {
      warning = 'This view requires administrator access.';
      stage = context.status;
    }
    if (stage === 'settings') {
      const scope = route.settingsScope || (owner.role === 'super_admin' ? 'system' : String(owner.organizationId));
      if (!(scope === 'system' || /^[1-9]\d{0,9}$/.test(scope)) ||
          owner.role !== 'super_admin' && scope !== String(owner.organizationId)) {
        stage = context.status;
        warning = 'That Settings scope is not available to this staff account.';
      } else {
        if (context.activeView === 'settings' && scope === views.settings.currentScope()) {
          return { name: 'settings', settingsScope: scope, panel: route.panel || undefined, warning };
        }
        const replacement = await views.settings.prepare(scope, departure.isCurrent);
        return replacement ? { name: 'settings', settingsScope: scope, panel: route.panel || undefined, replacement, warning } : null;
      }
    }
    if (['operations', 'analytics', 'profile', 'search'].includes(stage)) return { name: stage, warning };
    let scope = owner.role === 'super_admin' ? 'all' : String(owner.organizationId);
    if (owner.role === 'super_admin' && (catalogStale || /^[1-9]\d{0,9}$/.test(route.scope) && Number(route.scope) > 1)) {
      try {
        const result = await request('/api/asap/staff/organizations', { signal });
        organizations = (result?.data ?? result).filter(item => Number(item.id) > 1 && item.organizationCodeId === 2 && item.isActive);
        if (organizations.some(item => String(item.id) === route.scope)) scope = route.scope;
      } catch (error) {
        if (catalogStale || isAbortError(error) || error.status === 401) throw error;
      }
    }
    return { name: stage === 'additional_copies' ? 'additional-copies' : 'queue', scope,
      status: stage === 'additional_copies' ? context.status : titleStages.includes(stage) ? stage : 'suggestion', copyStatus: route.copyStatus,
      requestId: route.requestId, organizations, warning };
  }

  async function navigateFromUrl({ initial = false } = {}) {
    const owner = sessionIdentity.preferences();
    if (!owner) {
      if (getFeatures().some(feature => feature.inspectDeparture().blocked)) router.reject();
      return false;
    }
    const requested = router.requested(), entry = router.currentEntry();
    const nextSettingsScope = requested.settingsScope || (owner.role === 'super_admin' ? 'system' : String(owner.organizationId));
    const options = { settings: context.activeView === 'settings' &&
      (requested.stage !== 'settings' || nextSettingsScope !== views.settings.currentScope()) };
    const load = reads.begin('route');
    // An Operations section push can supersede a traversal without leaving
    // the current main view or starting another route load.
    const current = () => load.isCurrent() && sessionIdentity.isCurrent(owner) && entry === router.currentEntry();
    const departure = await prepareDeparture(options);
    if (!current()) return false;
    if (!departure) { router.reject(); return false; }
    try {
      const target = await validate(requested, load.signal, owner, departure);
      if (!current()) return false;
      if (!target) { router.reject(); return false; }
      if (target.replacement && !target.replacement.isCurrent()) { router.reject(); return false; }
      let detail = null, queue = null;
      if (target.requestId) {
        detail = await views[target.name].prepareDetail(target.requestId, { scope: target.scope });
        if (!current()) return false;
        if (!detail?.isCurrent() || !departure.isCurrent()) { router.reject(); return false; }
        if (target.name === 'queue') target.status = detail.request.status;
        else target.copyStatus = detail.request.status;
        queue = await views[target.name].prepare({ ...context, scope: target.scope, status: target.status, additionalCopyStatus: target.copyStatus }, detail.request);
        if (!current()) return false;
        if (!queue?.isCurrent() || !detail.isCurrent()) { router.reject(); return false; }
        target.scope = queue.scope;
      }
      // The visible source stays mounted during validation. Newly created drafts
      // or commands must obtain fresh permission before any source is discarded.
      const ready = (detail || await reviewCachedQueue(target.name, target, departure)) && await departure.revalidate();
      if (!current()) return false;
      if (!ready || (target.replacement && !target.replacement.isCurrent()) ||
          (queue && !queue.isCurrent()) || (detail && !detail.isCurrent()) || !departure.commit()) { router.reject(); return false; }
      closeTransient();
      const ticket = invalidate();
      if (target.replacement) target.replacement.accept();
      if (target.scope) align({ scope: target.scope, status: target.status,
        additionalCopyStatus: target.copyStatus });
      if (target.organizations) {
        catalogStale = false;
        views.queue.setLibraries(target.organizations);
        views['additional-copies'].setLibraries(target.organizations);
      }
      activate(target.name, { focusHeading: !(initial && target.name === 'queue') });
      if (target.requestId) {
        router.replaceRequest(target.requestId, target.name === 'additional-copies',
          { scope: context.scope, copyStatus: context.additionalCopyStatus },
          target.name === 'additional-copies' ? 'additional_copies' : context.status);
        router.remember();
      } else writeStage(target.name, true);
      if (target.warning) announce(target.warning, 'error');
      if (queue) queue.accept();
      if (detail) views[target.name].presentDetail(detail, {}, ticket);
      else if (target.name === 'queue') { await views.queue.refreshOnEntry?.(); }
      else { await views[target.name]?.refresh?.({ skipDeepLink: true }); }
      return true;
    } catch (error) {
      if (current() && !isAbortError(error) && error.status !== 401) {
        router.reject();
        announce(error.status === 404 && requested.requestId ? requested.stage === 'additional_copies'
          ? 'That additional-copy task is no longer available.' : 'That request is no longer available.'
          : error.message || 'The requested route could not be loaded.', 'error');
      }
      return false;
    } finally {
      reads.finish('route', load.token);
    }
  }

  async function openCreatedTitle(intent) {
    if (disposed || !sessionIdentity.isCurrent(intent.owner)) return null;
    const ticket = invalidate();
    if (intent.owner.role === 'super_admin') align({ scope: String(intent.libraryOrgId) });
    let queueRefreshed = false;
    try { queueRefreshed = await views.queue.refresh({ skipDeepLink: true, silent: true }) === true; }
    catch { /* The command already committed; a failed presentation read remains unavailable. */ }
    if (generation !== ticket || !sessionIdentity.isCurrent(intent.owner)) return null;
    let detailLoaded = false;
    try { detailLoaded = await views.queue.openDetail(intent.id, intent.opener, { align: true, history: 'push' }) === true; }
    catch { /* Preserve the captured command receipt if detail presentation cannot complete. */ }
    if (![ticket, ticket + 1].includes(generation) || !sessionIdentity.isCurrent(intent.owner)) return null;
    const completion = generation;
    return { queueRefreshed, detailLoaded,
      isCurrent: () => generation === completion && sessionIdentity.isCurrent(intent.owner) };
  }

  async function openExistingTitle(intent) {
    if (disposed || !sessionIdentity.isCurrent(intent.owner)) return false;
    return views.queue.openDetail(intent.id, intent.opener, { align: true, history: 'push' });
  }

  function captureClosedReview(owner) {
    const captured = context, ticket = generation, href = router.snapshot()?.href;
    return Object.freeze({ view: captured.activeView,
      isCurrent: () => !disposed && sessionIdentity.isCurrent(owner) && generation === ticket &&
        Object.entries(captured).every(([key, value]) => context[key] === value) && window.location.href === href });
  }

  async function reviewClosed({ owner, scope, review }) {
    if (!review?.isCurrent() || !['queue', 'additional-copies'].includes(review.view)) return null;
    align({ scope, status: 'closed', additionalCopyStatus: 'closed' });
    writeStage(review.view, true);
    const completion = captureClosedReview(owner);
    let titles = false, copies = false;
    try { titles = await views.queue.refresh({ skipDeepLink: true, silent: true }) === true; }
    catch { /* Completed DELETEs remain authoritative when a review read fails. */ }
    if (!completion.isCurrent()) return null;
    try { copies = await views['additional-copies'].refresh({ skipDeepLink: true, silent: true }) === true; }
    catch { /* Retain the ledger receipt until both Closed lists are available. */ }
    if (!completion.isCurrent()) return null;
    return { refreshed: titles && copies, isCurrent: completion.isCurrent };
  }

  function pushesDetail(options) {
    return options.history === 'push' || options.fromRecent;
  }
  async function beforeDetailOpen(options) {
    if (disposed || !sessionIdentity.actor() || router.busy()) return null;
    return prepareDeparture(options.authoritativeRefresh ? { request: false, copy: false } : {},
      { origin: pushesDetail(options) ? router.snapshot() : null, searchIsCurrent: options.searchIsCurrent });
  }
  async function alignTitle(request, options, owner, departure) {
    if (!departure?.isCurrent() || !sessionIdentity.isCurrent(owner)) return null;
    const scope = options.searchScope ?? (owner.role === 'super_admin' && (options.align || options.fromRecent) && context.scope !== 'all'
      ? views.queue.libraryScope(request.libraryOrgId) : context.scope);
    const accepted = views.queue.find(request.id);
    return prepareDetailAlignment('queue', { ...context, scope,
      status: titleStages.includes(request.status) ? request.status : context.status }, owner, departure,
      Boolean(options.align || options.fromRecent || options.searchScope), request, accepted);
  }
  async function alignCopy(request, options, owner, departure) {
    if (!departure?.isCurrent() || !sessionIdentity.isCurrent(owner)) return null;
    const scope = options.searchScope ?? (options.fromDeepLink && owner.role === 'super_admin' && context.scope !== 'all'
      ? views.queue.libraryScope(request.libraryOrgId) : context.scope);
    return prepareDetailAlignment('additional-copies', { ...context, scope,
      additionalCopyStatus: ['open', 'closed'].includes(request.status) ? request.status : context.additionalCopyStatus }, owner, departure,
      Boolean(options.searchScope));
  }
  async function prepareDetailAlignment(name, target, owner, departure, resetFilters = false, detail, accepted) {
    const matchesDetail = !detail || (accepted?.version === detail.version && accepted?.status === detail.status);
    const queue = matchesDetail && views[name].isReady(target, resetFilters)
      ? { scope: target.scope, isCurrent: departure.isCurrent, accept() {} }
      : await views[name].prepare(target, detail, resetFilters);
    if (!queue?.isCurrent() || !departure.isCurrent() || !sessionIdentity.isCurrent(owner)) return null;
    return { scope: queue.scope,
      async commit() {
        if (!queue.isCurrent() || !await departure.revalidate() || !queue.isCurrent() || !departure.commit()) return false;
        closeTransient(); const ticket = invalidate();
        align({ scope: queue.scope, status: target.status, additionalCopyStatus: target.additionalCopyStatus });
        catalogStale = false;
        activate(name);
        if (resetFilters && name !== 'queue') views[name].resetFilters();
        queue.accept();
        return ticket;
      }
    };
  }
  function detailOpened(request, copy, options) {
    if (pushesDetail(options)) router.pushRequest(request.id, copy ? 'additional_copies' : request.status,
      { scope: context.scope, copyStatus: context.additionalCopyStatus });
    else router.replaceRequest(request.id, copy, { scope: context.scope, copyStatus: context.additionalCopyStatus }, copy ? 'additional_copies' : context.status);
    router.remember();
  }
  function detailClosed(copy, options) {
    if (options.navigation) return;
    router.closeDetail(copy ? 'additional_copies' : context.status, { scope: context.scope, copyStatus: context.additionalCopyStatus });
    if (!router.busy()) router.remember();
  }
  async function prepareSuggestion() {
    if (!detailHost.isOpen()) return true;
    if (!await detailHost.requestClose({ navigation: true })) return false;
    writeStage('queue', true); return true;
  }
  async function openRecentTitle(intent) {
    if (disposed || !sessionIdentity.isCurrent(intent.owner)) return false;
    return views.queue.openDetail(intent.id, intent.opener, { fromRecent: true });
  }

  async function openSearchResult(intent) {
    if (disposed || !sessionIdentity.isCurrent(intent.owner) || !['title', 'copy'].includes(intent.type)) return false;
    return views[intent.type === 'copy' ? 'additional-copies' : 'queue'].openDetail(intent.id, intent.opener,
      { scope: intent.scope, searchScope: intent.scope, searchIsCurrent: intent.isCurrent, signal: intent.signal, history: 'push' });
  }

  return { context: () => context, generation: () => generation, align, queueScopeAccepted, organizationCatalogChanged, resolveOperationalScope, detailUpdated, prepareDeparture, allow, invalidate, openCreatedTitle, openExistingTitle,
    captureClosedReview, reviewClosed, beforeDetailOpen, alignTitle, alignCopy, detailOpened, detailClosed, prepareSuggestion, openRecentTitle, openSearchResult,
    settingsPanelChanged(panel) { invalidate(); router.pushSettingsPanel(panel); router.remember(); },
    settingsScopeChanged(scope, panel) {
      invalidate();
      if (panel) router.pushSettingsRoute(scope, panel);
      else router.pushSettingsScope(scope);
      router.remember();
    },
    switchView, changeQueueContext, navigateFromUrl,
    start() { router.start(navigateFromUrl); },
    dispose() { disposed = true; cancelConfirmations(); reads.begin('route').abort(); reads.begin('operational-catalog').abort(); router.dispose(); }
  };
}
