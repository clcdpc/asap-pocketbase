import { authorizedJson, isAbortError } from './http.js';
import { createSessionIdentity } from './session-identity.js';
import { createClaimsFilter } from './claims-filter.js';
import { createSessionCoordinator } from './session.js';
import { createStaffShell } from './shell.js';
import { createRouter, readInitialSignInFailure } from './router.js';
import { createNavigationController } from './navigation.js';
import { createDetailHost } from './detail-host.js';
import { createTitleQueue, createCopyQueue } from './queues.js';
import { createCopyCounts } from './copy-counts.js';
import { createTitleDetailController } from './title-detail.js';
import { createCopyDetailController } from './copy-detail.js';
import { createCopyCreationController } from './copy-creation.js';
import { createSuggestionController } from './suggestion-controller.js';
import { createBulkDeleteController } from './bulk-delete.js';
import { createProfileController } from './profile-controller.js';
import { createOperationsController } from './operations-controller.js';
import { createSettingsController } from './settings.js';
import { createAnalyticsController } from './analytics.js';
import { createPolarisLookup } from './research.js';
import { disposeConfirmations } from './confirmation.js';
import { createSubmissionSearch } from './search.js';

export function createWorkflowApp() {
  const get = selector => document.querySelector(selector);
  const sessionIdentity = createSessionIdentity(), router = createRouter();
  const claimsFilter = createClaimsFilter({ sessionIdentity });
  const detailHost = createDetailHost({ root: get('#request-dialog') });
  const shell = createStaffShell({ root: document, sessionIdentity,
    getContext: () => navigation.context(), settingsScope: () => settings.currentScope(), operationsScope: () => operations.currentScope(),
    openRecentTitle: intent => navigation.openRecentTitle(intent),
    onViewIntent: name => navigation.switchView(name), onSignOutIntent: () => session.signOut()
  });
  const announce = shell.announce, onReceipt = shell.recordReceipt, clearReceipt = shell.clearReceipt;
  const copyCounts = createCopyCounts({ root: document, sessionIdentity, getScope: () => navigation.context().scope });
  function copyCreatedOrUnconfirmed(owner) {
    if (!sessionIdentity.isCurrent(owner)) return;
    copyQueue.markStale();
    void copyCounts.refresh(owner);
  }
  const polarisLookup = createPolarisLookup({ authorizedJson, isAbortError, announce, sessionIdentity, onReceipt, clearReceipt,
    onCopyChanged: copyCreatedOrUnconfirmed });
  const analytics = createAnalyticsController({ root: get('#analytics-container'), sessionIdentity });
  const navigation = createNavigationController({ router, sessionIdentity, detailHost, announce,
    beforeDeparture: () => search.dismissForNavigation(),
    present: shell.presentView,
    onInvalidate: () => {
      titleDetail.invalidate(); copyDetail.invalidate(); titleQueue.invalidate(); copyQueue.invalidate();
      suggestion.invalidate(); operations.invalidate();
      search.invalidate();
    },
    closeTransient: () => {
      if (detailHost.isOpen()) detailHost.requestClose({ navigation: true, guarded: true });
      if (suggestion.isOpen()) suggestion.close({ guarded: true, navigation: true, focusButton: false });
    },
    onContextChanged: (next, previous) => {
      if (!get('#workspace').hidden) copyCounts.contextChanged(next, previous);
      titleQueue.contextChanged(next, previous); copyQueue.contextChanged(next, previous);
      if (!get('#workspace').hidden && next.activeView !== 'queue' &&
          (next.scope !== previous.scope || next.activeView !== previous.activeView)) {
        refreshHiddenTitleQueue();
      }
      bulk.contextChanged(next); shell.contextChanged(next, previous);
    },
    getFeatures: () => [
      { key: 'session', inspectDeparture: session.inspectDeparture },
      { key: 'catalog', inspectDeparture: polarisLookup.inspectDeparture },
      { key: 'operations', inspectDeparture: operations.inspectDeparture },
      { key: 'analytics', inspectDeparture: analytics.inspectDeparture },
      { key: 'bulk', inspectDeparture: bulk.inspectDeparture, discardDeparture: () => bulk.close({ navigation: true }) },
      { key: 'profile', inspectDeparture: profile.inspectDeparture, discardDeparture: () => { if (profile.isDirty()) profile.discardDraft(); } },
      { key: 'settings', inspectDeparture: settings.inspectDeparture, reportBlocked: settings.reportBlocked,
        discardDeparture: () => { if (settings.isDirty()) settings.discardDraft(); } },
      { key: 'request', inspectDeparture: titleDetail.inspectDeparture },
      { key: 'copy', inspectDeparture: copyDetail.inspectDeparture },
      { key: 'suggestion', inspectDeparture: suggestion.inspectDeparture, reportBlocked: suggestion.reportBlocked }
    ],
    views: {
      queue: {
        activate: options => titleQueue.activate(options), deactivate: () => titleQueue.deactivate(),
        refresh: options => titleQueue.refresh(options), render: () => titleQueue.render(),
        prepare: (...args) => titleQueue.prepare(...args), markStale: () => titleQueue.markStale(),
        isReady: (context, resetFilters) => titleQueue.isReady(context, resetFilters),
        reviewSession: owner => session.refreshCurrentStaff(owner, { ifChanged: true }),
        prepareDetail: (id, options) => titleDetail.prepare(id, options), presentDetail: (target, options, ticket) => titleDetail.present(target, null, options, ticket),
        refreshOnEntry: options => titleQueue.refreshOnEntry(options), setLibraries: libraries => populateScopes(libraries),
        find: id => titleQueue.find(id), libraryScope: id => titleQueue.libraryScope(id),
        openDetail: (id, opener, options = { align: true }) => titleDetail.open(id, opener, options),
        closeOverlay: () => detailHost.isOpen() ? detailHost.requestClose() : suggestion.isOpen() ? suggestion.close() : null
      },
      'additional-copies': {
        activate: options => copyQueue.activate(options), deactivate: () => copyQueue.deactivate(),
        refresh: options => copyQueue.refresh(options), render: () => copyQueue.render(),
        prepare: context => copyQueue.prepare(context),
        isReady: context => copyQueue.isReady(context),
        prepareDetail: (id, options) => copyDetail.prepare(id, options), presentDetail: (target, options, ticket) => copyDetail.present(target, null, options, ticket),
        refreshOnEntry: options => copyQueue.refreshOnEntry(options), setLibraries: libraries => populateScopes(libraries),
        resetFilters: () => copyQueue.resetFilters(),
        openDetail: (id, opener, options = { fromDeepLink: true }) => copyDetail.open(id, opener, options),
        closeOverlay: () => detailHost.isOpen() ? detailHost.requestClose() : suggestion.isOpen() ? suggestion.close() : null
      },
      settings: { activate: options => { void settings.activate(options.panel); }, deactivate: () => settings.suspend(),
        prepare: (scope, isCurrent) => settings.prepareScope(scope, isCurrent),
        isReady: () => settings.isReady(),
        currentScope: () => settings.currentScope(), currentPanel: () => settings.currentPanel() },
      operations: { activate: () => operations.activate(router.requested().stage === 'operations' ? router.requested().operations : undefined), deactivate: () => operations.deactivate(),
        currentRoute: () => operations.currentRoute(),
        refresh: options => operations.refresh(options), refreshOnEntry: options => operations.refreshOnEntry(options) },
      profile: { activate: () => profile.activate(), deactivate: () => profile.deactivate() },
      analytics: { activate: () => analytics.activate(), deactivate: () => analytics.deactivate(),
        refresh: () => analytics.refresh(), refreshOnEntry: () => analytics.refresh() },
      search: { activate: () => search.activate(), deactivate: () => search.deactivate() }
    }
  });

  const titleQueue = createTitleQueue({ root: get('#queue-view'), sessionIdentity, claimsFilter, announce, polarisLookup,
    onExplicitRefresh: copyCounts.refresh,
    getContext: navigation.context, onOpen: (id, opener, options = {}) => titleDetail.open(id, opener, { history: 'push', ...options }),
    onNewSuggestion: (barcode, opener, id) => suggestion.open(opener, { barcode, focusReturn: titleQueue.quickCreateFocusReturn(id) }),
    onScopeIntent: scope => navigation.changeQueueContext('queue', { scope }),
    onStatusIntent: status => navigation.changeQueueContext('queue', { status }),
    onScopeAccepted: navigation.queueScopeAccepted, onLibraries: populateScopes,
    resolveScope: navigation.resolveOperationalScope,
    onRendered: () => bulk.contextChanged(navigation.context()), onRefreshed: shell.queueRefreshed
  });
  const copyCreation = createCopyCreationController({ root: get('#additional-copy-create-dialog'), sessionIdentity, announce, onReceipt, clearReceipt,
    onRecoveryChanged: change => {
      if (!sessionIdentity.isCurrent(change.owner)) return;
      if (change.committed || change.restored) copyQueue.markStale();
      if (change.uncertain) { copyQueue.invalidate(); copyQueue.render(); }
      if (change.committed || change.uncertain) void copyCounts.refresh(change.owner);
    },
    onParentChanged: (parent, opener) => parent.refresh(opener)
  });
  const copyDetail = createCopyDetailController({ host: detailHost, sessionIdentity, announce, onReceipt, clearReceipt,
    onCopyChanged: copyCounts.refresh,
    beforeOpen: navigation.beforeDetailOpen, isNavigationCurrent: ticket => navigation.generation() === ticket,
    getNavigationGeneration: navigation.generation, onAlign: navigation.alignCopy,
    onOpened: (request, options) => navigation.detailOpened(request, true, options),
    onUpdated: request => navigation.detailUpdated(request, true),
    beforeClose: () => navigation.allow({ settings: false, suggestion: false }),
    onClosed: options => navigation.detailClosed(true, options),
    getFocusReturn: (id, opener) => copyQueue.focusReturn(id, opener), refreshQueue: options => copyQueue.refresh(options),
    refreshCurrentStaff: owner => session.refreshCurrentStaff(owner)
  });
  const copyQueue = createCopyQueue({ root: get('#additional-copy-view'), sessionIdentity, claimsFilter, announce,
    onExplicitRefresh() { void copyCounts.refresh(); void titleQueue.refresh({ silent: true }); },
    getContext: navigation.context, onOpen: (id, opener) => copyDetail.open(id, opener, { history: 'push' }),
    onScopeIntent: scope => navigation.changeQueueContext('additional-copies', { scope }),
    onStatusIntent: additionalCopyStatus => navigation.changeQueueContext('additional-copies', { additionalCopyStatus }),
    onScopeAccepted: navigation.queueScopeAccepted, onLibraries: populateScopes,
    resolveScope: navigation.resolveOperationalScope,
    onRendered: () => bulk.contextChanged(navigation.context()), onRefreshed() {},
    recovery: { current: copyCreation.review.current, begin: copyCreation.review.begin, loaded: copyCreation.review.loaded,
      acknowledge: () => copyCreation.review.acknowledge(navigation.context()) }
  });
  const titleDetail = createTitleDetailController({ host: detailHost, sessionIdentity, polarisLookup, copyCreation, announce, onReceipt, clearReceipt,
    onTitleChanged: titleQueue.requireRefresh,
    onCopyChanged: copyCreatedOrUnconfirmed,
    beforeOpen: navigation.beforeDetailOpen, isNavigationCurrent: ticket => navigation.generation() === ticket,
    getNavigationGeneration: navigation.generation, getScope: () => navigation.context().scope, onAlign: navigation.alignTitle,
    onOpened: (request, options) => navigation.detailOpened(request, false, options),
    onUpdated: navigation.detailUpdated,
    beforeClose: () => navigation.allow({ settings: false, suggestion: false }), onClosed: options => navigation.detailClosed(false, options),
    getFocusReturn: (id, opener) => titleQueue.focusReturn(id, opener), refreshQueue: options => titleQueue.refresh(options), queueSequence: titleQueue.sequence,
    rememberOpened: shell.rememberOpened, forgetUnavailable: shell.forgetUnavailable,
    refreshCurrentStaff: owner => session.refreshCurrentStaff(owner),
    onOpenEmailOperation: async intent => {
      const owner = sessionIdentity.preferences();
      if (!sessionIdentity.isCurrent(owner) || typeof intent?.isCurrent !== 'function' || !intent.isCurrent()) return false;
      if (!await navigation.switchView('operations') || !sessionIdentity.isCurrent(owner) ||
          navigation.context().activeView !== 'operations') return false;
      // Accepted navigation deliberately disposes the source detail. Its old
      // lease is checked before departure; the destination owns reads afterward.
      return operations.openEmailReference(intent);
    },
    onNewSuggestion: (barcode, opener, id) => suggestion.open(opener, { barcode, focusReturn: titleQueue.quickCreateFocusReturn(id) })
  });
  const suggestion = createSuggestionController({ root: get('#staff-suggestion-dialog'), trigger: get('#new-suggestion'), sessionIdentity, polarisLookup, announce,
    onTitleChanged: titleQueue.requireRefresh,
    getNavigationGeneration: navigation.generation,
    getScope: () => navigation.context().scope,
    getLibraries: titleQueue.libraries, beforeOpen: navigation.prepareSuggestion, beforeClose: () => navigation.allow({ settings: false, request: false }),
    openCreatedTitle: navigation.openCreatedTitle, openExistingTitle: navigation.openExistingTitle, onReceipt, clearReceipt
  });
  const bulk = createBulkDeleteController({ root: get('#bulk-delete-dialog'), titleTrigger: get('#bulk-delete-closed'), copyTrigger: get('#bulk-delete-closed-copies'),
    onTitleChanged: titleQueue.requireRefresh,
    onCopyChanged: copyCounts.refresh,
    sessionIdentity, getLibraries: titleQueue.libraries, beforeOpen: () => navigation.allow(), beforeExecute: () => navigation.allow({ bulk: false }),
    captureReview: navigation.captureClosedReview, reviewClosed: navigation.reviewClosed, onReceipt, clearReceipt,
    onSessionLost: () => session.lose(), onAccessUnavailable: () => session.accessUnavailable()
  });
  const operations = createOperationsController({ root: get('#operations-view'), sessionIdentity, announce, currentEntry: router.currentEntry,
    onOpenRequest: ({ id, opener, isCurrent, signal }) => titleDetail.open(id, opener,
      { history: 'push', align: true, searchIsCurrent: isCurrent, signal }),
    onScopeChange: shell.refreshReadiness, onReceipt, clearReceipt,
    onRouteChange: (route, options) => router.pushOperationsRoute(route, options)
  });
  const profile = createProfileController({ root: get('#profile-view'), sessionIdentity, announce, onReceipt, clearReceipt,
    onPreferences: (staff, owner) => session.updatePreferences(staff, owner),
    onSessionLost: message => session.lose(message), onAccessUnavailable: () => session.accessUnavailable()
  });
  const settings = createSettingsController({ root: get('#settings-view'), tab: get('#settings-view-tab'), announce,
    prepareDeparture: navigation.prepareDeparture,
    onPanelChange: navigation.settingsPanelChanged,
    onScopeChange: (scope, panel) => { navigation.settingsScopeChanged(scope, panel); void shell.refreshReadiness(); },
    onEmailTestOperations: async (organizationId, intent) => {
      const owner = sessionIdentity.preferences();
      if (intent.ownerKey !== sessionIdentity.actor()?.key) return;
      if (await navigation.switchView('operations') && sessionIdentity.isCurrent(owner)) await operations.openEmailScope(organizationId);
    },
    onEmailTestSubmitted: owner => {
      if (owner.ownerKey === sessionIdentity.actor()?.key) return operations.refresh({ silent: true, reconcileTest: false });
    },
    onStaffAuditHistory: async (organizationId, intent) => {
      const owner = sessionIdentity.preferences();
      if (intent.ownerKey !== sessionIdentity.actor()?.key) return;
      if (await navigation.switchView('operations') && sessionIdentity.isCurrent(owner)) await operations.openStaffAuditScope(organizationId);
    },
    refreshCurrentStaff: owner => session.refreshCurrentStaff(owner),
    onConfigurationCommitted: (owner, scope) => {
      if (!sessionIdentity.isCurrent(owner)) return;
      titleDetail.invalidateConfiguration(scope); refreshTitleProjection(scope); copyQueue.markStale(scope);
      shell.configurationCommitted(scope);
    },
    onStaffAccessCommitted: owner => {
      if (!sessionIdentity.isCurrent(owner)) return;
      refreshTitleProjection(); copyQueue.markStale();
      void copyCounts.refresh(owner);
    },
    onOrganizationCatalogCommitted: organizationCatalogCommitted,
    onCommitted: (message, owner, attempt) => shell.recordReceipt(`${message} Sign in again to review the current values.`, owner, attempt, { feature: 'settings' }),
    onUnconfirmed: (message, owner, attempt) => shell.recordReceipt(`${message} Sign in again and check saved values before retrying.`, owner, attempt, { feature: 'settings' }),
    onInterrupted: (message, owner, attempt) => shell.recordReceipt(message, owner, attempt, { feature: 'settings' }),
    onRefreshed: (owner, review) => {
      shell.settingsRefreshed(owner, review);
      if (sessionIdentity.isCurrent(owner) && review.kind === 'settings' && !review.unchangedLibrary) {
        titleDetail.invalidateConfiguration(review.scope);
      }
      if (sessionIdentity.isCurrent(owner) && review.kind === 'staff' && review.changed) {
        if (!review.confirmed) { refreshTitleProjection(); }
        copyQueue.markStale();
        void copyCounts.refresh(owner);
      }
      if (sessionIdentity.isCurrent(owner) && review.kind === 'settings' && review.changed) {
        shell.configurationCommitted(review.scope);
        if (review.catalogChanged) { organizationCatalogCommitted(owner); }
        else { refreshTitleProjection(review.scope); copyQueue.markStale(review.scope); }
      }
    }
  });
  const search = createSubmissionSearch({ dialog: get('#search-dialog'), view: get('#search-view'), launcher: get('#search-asap'),
    sessionIdentity, announce,
    getScope: () => navigation.context().activeView === 'settings' ? settings.currentScope()
      : navigation.context().activeView === 'operations' ? operations.currentScope()
        : navigation.context().activeView === 'analytics' ? analytics.currentScope() : navigation.context().scope,
    canOpen: () => ![session, polarisLookup, titleDetail, copyDetail, suggestion, settings, operations].some(feature => feature.inspectDeparture?.().blocked),
    openResult: navigation.openSearchResult, openAll: () => navigation.switchView('search') });
  const features = [search, bulk, suggestion, titleDetail, copyCreation, copyDetail, detailHost, polarisLookup,
    operations, titleQueue, copyQueue, copyCounts, profile, settings, analytics];
  const session = createSessionCoordinator({ identity: sessionIdentity, shell, navigation, getFeatures: () => features,
    initialSignInFailure: readInitialSignInFailure(),
    onAccepted: staff => navigation.align({ scope: staff.role === 'super_admin' ? 'all' : String(staff.organizationId) }),
    onPreferencesChanged: staff => {
      titleQueue.preferencesChanged(); copyQueue.preferencesChanged(); profile.preferencesChanged(staff); settings.setStaff(staff);
    }
  });
  function populateScopes(libraries) { operations.setLibraries(libraries); titleQueue.setLibraries(libraries); copyQueue.setLibraries(libraries); }
  function refreshHiddenTitleQueue() {
    // Let navigation commit its destination and catalog changes retire the old scope first.
    queueMicrotask(() => {
      if (!disposed && navigation.context().activeView !== 'queue' && sessionIdentity.actor()) {
        void titleQueue.refreshOnEntry({ silent: true });
      }
    });
  }
  function refreshTitleProjection(scope) {
    titleQueue.markStale(scope);
    refreshHiddenTitleQueue();
  }
  function organizationCatalogCommitted(owner, change) {
    if (!sessionIdentity.isCurrent(owner)) return;
    titleQueue.markStale(); copyQueue.markStale();
    populateScopes([]); operations.retireCatalog();
    const previousScope = navigation.context().scope;
    navigation.organizationCatalogChanged(change);
    refreshHiddenTitleQueue();
    if (previousScope === navigation.context().scope) void copyCounts.refresh(owner);
  }
  let started = false, disposed = false;
  return {
    async start() {
      if (started || disposed) return;
      started = true; settings.bind(); navigation.start(); await session.start();
      // A rejected initial detail link can leave the authorized default queue active.
      copyCounts.ensureScope();
      if (sessionIdentity.actor() && titleQueue.sequence() === 0) { void titleQueue.refreshOnEntry({ silent: true }); }
    },
    dispose() { if (disposed) return; disposed = true; session.dispose(); shell.dispose(); navigation.dispose(); for (const feature of features) feature.dispose?.(); disposeConfirmations(); }
  };
}
